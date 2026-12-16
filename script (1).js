'use strict';
/* =====================================================================
   MEDiMiND - Refactored Core (Merged with Full UI, OCR, Auth & Alarm Engine)
   ===================================================================== */

/* ---------- 1. Constants ---------- */
const STORAGE_KEYS = Object.freeze({
  app: 'MEDIMIND_ACCOUNTS_V1',
  cloudUrl: 'MEDIMIND_CLOUD_URL',
  gemini: 'MEDIMIND_GEMINI_KEY',
});
const MISSED_WINDOW_MIN = 60;     // dose counts as "missed" for 60 min after due time
const CHECK_INTERVAL_MS = 1000;   // Web Worker tick
const FALLBACK_CHECK_MS = 2000;   // used if Worker is unavailable
const CLOUD_DEBOUNCE_MS = 800;

const DEFAULT_ALARM = Object.freeze({
  enabled: true, tone: 'chime', repeat: true, vibrate: true,
  customData: '', customName: '', autoWhatsApp: false, keepAwake: true,
});

/* ---------- 2. Logger ---------- */
const log = {
  warn: (ctx, err) => console.warn(`[MEDiMiND] ${ctx}:`, err),
  error: (ctx, err) => console.error(`[MEDiMiND] ${ctx}:`, err),
};

/* ---------- 3. Pure Helpers ---------- */
const pad2 = (n) => String(n).padStart(2, '0');

const toMinutes = (t) => {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + (m || 0);
};

const nowMinutes = (d = new Date()) => d.getHours() * 60 + d.getMinutes();

const dateKey = (d = new Date()) =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

function formatTime12(t) {
  if (!t) return '';
  const [h, m = '00'] = t.split(':');
  const hour = Number(h);
  return `${hour % 12 || 12}:${pad2(m)} ${hour >= 12 ? 'PM' : 'AM'}`;
}

/* Temporary aliases for existing UI code */
const fmt12 = formatTime12;
const mins = toMinutes;
const dk = dateKey;
const nowMin = nowMinutes;

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);

const isValidEmail = (email) =>
  /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(String(email ?? '').trim());

const newId = (prefix) =>
  `${prefix}_${globalThis.crypto?.randomUUID?.() ?? Date.now() + Math.random().toString(36).slice(2)}`;

function getDoseState({ medTime, nowMin, status }) {
  if (status) return 'done';
  const medMin = toMinutes(medTime);
  if (medMin === nowMin) return 'due';
  if (medMin < nowMin && nowMin - medMin <= MISSED_WINDOW_MIN) return 'missed';
  return 'upcoming';
}

/* ---------- 4. Safe localStorage Wrapper ---------- */
const storage = {
  read(key) {
    try { return localStorage.getItem(key); }
    catch (e) { log.warn(`read ${key}`, e); return null; }
  },
  write(key, value) {
    try { localStorage.setItem(key, value); return true; }
    catch (e) { log.error(`write ${key} (storage full or blocked?)`, e); return false; }
  },
  remove(key) {
    try { localStorage.removeItem(key); }
    catch (e) { log.warn(`remove ${key}`, e); }
  },
};

/* ---------- 5. State ---------- */
const APP = { users: {}, currentUser: null, cloudUrl: '', geminiKey: '', alarm: { ...DEFAULT_ALARM }, push: { url: '', key: '', on: false } };
let S = null;                 // active profile
const fired = new Set();      // alarms already fired today
let saveError = '';           // show this in the UI if saving fails
let cloudTimer = null;

var authMode='login';
var menuOpen=false;
var profMenuOpen=false;
var setTab='meds';
var cloudStatus='';
var cloudSyncing=false;
var authLoading=false;
var authAdvOpen=false;
var alarmTimer=null;
var activeAlarmMed=null;
var audioCtx=null;
var customAudioEl=null;
var wakeLockObj=null;

/* Info Scanner State */
var camStream=null;
var camOpen=false;
var scanPreviewUrl='';
var scanStatusMsg='';
var detectedWords=[];

/* Doctor Prescription Upload & Schedule State */
var rxCamStream=null;
var rxCamOpen=false;
var rxPreviewUrl='';
var rxStatusMsg='';
var rxItems=[];
var rxRawText='';

const createSos = () => ({
  cg: { n: 'Caregiver', p: '', e: '' },
  son: { n: 'Son', p: '' },
  dau: { n: 'Daughter', p: '' },
  notes: '',
});

const defaultProfile = (name = '', relation = 'Self') => ({
  id: newId('prof'),
  relation, name,
  phone: '', email: '', age: '', height: '',
  meds: [],
  sos: createSos(),
  logs: {},
});

/* ---------- 6. Load / Save ---------- */
function loadApp() {
  const savedUrl = storage.read(STORAGE_KEYS.cloudUrl) ?? '';
  const savedGem = storage.read(STORAGE_KEYS.gemini) ?? '';
  APP.cloudUrl = savedUrl;
  APP.geminiKey = savedGem;

  const raw = storage.read(STORAGE_KEYS.app);
  if (!raw) return;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    log.error('Saved data is corrupt, keeping a backup copy', e);
    storage.write(`${STORAGE_KEYS.app}_CORRUPT_BACKUP`, raw);
    return;
  }
  if (!parsed || typeof parsed !== 'object') return;

  APP.users = parsed.users ?? {};
  APP.currentUser = parsed.currentUser ?? null;
  APP.cloudUrl = parsed.cloudUrl || savedUrl;
  APP.geminiKey = parsed.geminiKey || savedGem;
  APP.alarm = { ...DEFAULT_ALARM, ...parsed.alarm };
  APP.push = { url: '', key: '', on: false, ...(parsed.push ?? {}) };
}

function saveApp(arg = {}) {
  const skipCloud = typeof arg === 'boolean' ? arg : Boolean(arg.skipCloud);
  const ok = storage.write(STORAGE_KEYS.app, JSON.stringify(APP));
  saveError = ok ? '' : 'Could not save data on this device (storage full or blocked).';

  if (APP.cloudUrl) storage.write(STORAGE_KEYS.cloudUrl, APP.cloudUrl);
  if (APP.geminiKey) storage.write(STORAGE_KEYS.gemini, APP.geminiKey);
  else storage.remove(STORAGE_KEYS.gemini);

  if (!skipCloud && APP.users[APP.currentUser]) scheduleCloudPush();
  if (APP.push && APP.push.on) pushSyncSoon();
  return ok;
}

function scheduleCloudPush() {
  clearTimeout(cloudTimer);
  cloudTimer = setTimeout(() => pushUserToCloud(APP.currentUser), CLOUD_DEBOUNCE_MS);
}

function persist() {
  const user = APP.users[APP.currentUser];
  if (user) user.updatedAt = Date.now();
  return saveApp();
}

/* ---------- 7. Active Profile Sync ---------- */
function syncActiveProfile() {
  const user = APP.users[APP.currentUser];
  if (!user) { APP.currentUser = null; S = null; return; }

  if (!Array.isArray(user.profiles) || !user.profiles.length) {
    user.profiles = [defaultProfile(user.displayName || APP.currentUser, 'Self')];
  }
  if (!user.profiles.some((p) => p.id === user.activeProfileId)) {
    user.activeProfileId = user.profiles[0].id;
  }

  S = user.profiles.find((p) => p.id === user.activeProfileId);
  S.phone ??= '';
  if (!isValidEmail(S.email)) S.email = '';
  S.sos ??= createSos();
  S.sos.cg ??= createSos().cg;
  if (!isValidEmail(S.sos.cg.e)) S.sos.cg.e = '';
}

/* ---------- 8. Alarm Check & Event Delegation ---------- */
function check() {
  const user = APP.users[APP.currentUser];
  if (!user) return;

  const todayStr = dateKey();
  const curMin = nowMinutes();

  for (const prof of user.profiles) {
    for (const med of prof.meds) {
      if (!med.t) continue;

      const status = prof.logs[`${todayStr}|${med.id}`] ?? null;
      const state = getDoseState({ medTime: med.t, nowMin: curMin, status });
      if (state !== 'due' && state !== 'missed') continue;

      const fireKey = `${prof.id}|${todayStr}|${med.id}`;
      if (fired.has(fireKey)) continue;
      fired.add(fireKey);

      triggerAlert(prof, med, state === 'missed');
    }
  }
}

function triggerAlert(prof, med, isLate) {
  const doseText = med.dose ? ` (${esc(med.dose)})` : '';
  const message = `[${esc(prof.name)}] ${isLate ? 'Missed Dose Alert: ' : 'Time to take '}`
    + `<b>${esc(med.n)}</b>${doseText} (${formatTime12(med.t)})`;

  const caregiverPhone = prof.sos?.cg?.p || '';
  const links = [
    `<a class="wa-btn" href="${esc(getWhatsAppLink(prof.phone, prof, med))}" target="_blank" rel="noopener">WhatsApp Self</a>`,
    caregiverPhone
      ? `<a class="wa-btn" href="${esc(getWhatsAppLink(caregiverPhone, prof, med))}" target="_blank" rel="noopener">WhatsApp Caregiver</a>`
      : '',
    `<a href="${esc(getSmsLink(prof, med))}">SMS</a>`,
    `<a href="${esc(getGmailLink(prof, med))}" target="_blank" rel="noopener">Gmail</a>`,
  ].join('');

  const banner = document.getElementById('alert');
  banner.innerHTML = `
    <div class="alert-box">
      <div>${message}</div>
      <div class="alert-btns">
        <button data-action="markTaken" data-profile="${esc(prof.id)}" data-med="${esc(med.id)}">Mark Taken</button>
        ${links}
        <button class="stop" data-action="stopAlarm">Stop Alarm</button>
      </div>
    </div>`;
  banner.style.display = 'block';

  startAlarmSound(prof.id, med.id);

  if (APP.alarm.autoWhatsApp) {
    const target = prof.phone || caregiverPhone;
    if (target) window.open(getWhatsAppLink(target, prof, med), '_blank', 'noopener');
  }

  showAlarmNotification(prof, med, isLate);
}

let swReg = null;
function showAlarmNotification(prof, med, isLate) {
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const title = `MEDiMiND Alarm (${prof.name})`;
    const body = `[${prof.name}] ${isLate ? 'Missed dose: ' : 'Time to take '}${med.n}${med.dose ? ` (${med.dose})` : ''} at ${formatTime12(med.t)}`;
    if (swReg && swReg.showNotification) {
      swReg.showNotification(title, {
        body, tag: `${prof.id}|${dateKey()}|${med.id}`, renotify: true, requireInteraction: true,
        icon: 'icon-192.png', badge: 'icon-192.png', vibrate: [300, 150, 300],
        data: { profile: prof.id, med: med.id },
        actions: [{ action: 'taken', title: 'Mark Taken' }]
      });
    } else { new Notification(title, { body }); }
  } catch (e) { log.warn('notification', e); }
}

const ACTIONS = {
  markTaken: ({ profile, med }) => markFromAlarm(profile, Number(med)),
  stopAlarm: () => stopAlarmSound(),
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const handler = ACTIONS[el.dataset.action];
  if (handler) handler(el.dataset, e);
});

function startBackgroundWorker() {
  const useFallback = () => setInterval(check, FALLBACK_CHECK_MS);
  try {
    const src = `setInterval(() => postMessage('tick'), ${CHECK_INTERVAL_MS});`;
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const worker = new Worker(url);
    worker.onmessage = () => check();
    worker.onerror = (e) => { log.warn('worker failed, using fallback timer', e); worker.terminate(); useFallback(); };
  } catch (e) {
    log.warn('Worker unavailable, using fallback timer', e);
    useFallback();
  }
}

/* =========================================================
   12-HOUR AM/PM TIME PICKER HELPERS
   ========================================================= */
function parse24Parts(t){
  var p=(t||'09:00').split(':');
  var h24=parseInt(p[0],10);
  if(isNaN(h24))h24=9;
  var m=('0'+(parseInt(p[1],10)||0)).slice(-2);
  var ap=h24>=12?'PM':'AM';
  var h12=h24%12||12;
  return {h12:('0'+h12).slice(-2),m:m,ap:ap};
}

function build24Time(h12,m,ap){
  var h=parseInt(h12,10)||12;
  if(ap==='AM'){
    if(h===12)h=0;
  }else{
    if(h!==12)h+=12;
  }
  return ('0'+h).slice(-2)+':'+('0'+(parseInt(m,10)||0)).slice(-2);
}

function render12HourPicker(prefix,time24,onChangeJs){
  var pt=parse24Parts(time24);
  var hrs=['01','02','03','04','05','06','07','08','09','10','11','12'].map(function(h){
    return '<option value="'+h+'"'+(pt.h12===h?' selected':'')+'>'+h+'</option>';
  }).join('');
  var minsOpts=[];
  for(var i=0;i<60;i++){
    var mm=('0'+i).slice(-2);
    minsOpts.push('<option value="'+mm+'"'+(pt.m===mm?' selected':'')+'>'+mm+'</option>');
  }
  var apOpts='<option value="AM"'+(pt.ap==='AM'?' selected':'')+'>AM</option><option value="PM"'+(pt.ap==='PM'?' selected':'')+'>PM</option>';
  return '<div class="time-12-wrap">'
    +'<select id="'+prefix+'_h" aria-label="Hour" onchange="'+onChangeJs+'">'+hrs+'</select>'
    +'<b>:</b>'
    +'<select id="'+prefix+'_m" aria-label="Minute" onchange="'+onChangeJs+'">'+minsOpts.join('')+'</select>'
    +'<select id="'+prefix+'_ap" aria-label="AM or PM" onchange="'+onChangeJs+'">'+apOpts+'</select>'
    +'</div>';
}

function read12HourPicker(prefix){
  var h=$(prefix+'_h')?$(prefix+'_h').value:'09';
  var m=$(prefix+'_m')?$(prefix+'_m').value:'00';
  var ap=$(prefix+'_ap')?$(prefix+'_ap').value:'AM';
  return build24Time(h,m,ap);
}

/* =========================================================
   CRYPTOGRAPHIC SALTED SHA-256 PASSWORD HASHING
   ========================================================= */
function generateSalt(){
  var arr=new Uint8Array(16);
  if(window.crypto && window.crypto.getRandomValues){
    window.crypto.getRandomValues(arr);
  }else{
    for(var i=0;i<16;i++)arr[i]=Math.floor(Math.random()*256);
  }
  return Array.from(arr,function(b){return ('0'+b.toString(16)).slice(-2)}).join('');
}

function hexToBytes(h){var a=new Uint8Array(h.length/2);for(var i=0;i<a.length;i++)a[i]=parseInt(h.substr(i*2,2),16);return a}
function bytesToHex(u){return Array.from(u,function(b){return ('0'+b.toString(16)).slice(-2)}).join('')}
function bytesToB64(u){var t='';for(var i=0;i<u.length;i++)t+=String.fromCharCode(u[i]);return btoa(t)}
function b64ToBytes(b){var t=atob(b),u=new Uint8Array(t.length);for(var i=0;i<t.length;i++)u[i]=t.charCodeAt(i);return u}
var PBKDF2_ITER=310000;
async function hashPassword(password,salt){
  if(!(window.crypto&&window.crypto.subtle))throw new Error('Secure context required');
  var base=await crypto.subtle.importKey('raw',new TextEncoder().encode(String(password)),'PBKDF2',false,['deriveBits']);
  var bits=await crypto.subtle.deriveBits({name:'PBKDF2',salt:hexToBytes(salt),iterations:PBKDF2_ITER,hash:'SHA-256'},base,256);
  return 'pbkdf2$'+bytesToHex(new Uint8Array(bits));
}
async function hashPasswordLegacy(password,salt){
  var input=salt+':'+String(password);
  if(window.crypto && window.crypto.subtle && typeof TextEncoder!=='undefined'){
    var data=new TextEncoder().encode(input);
    var hashBuf=await window.crypto.subtle.digest('SHA-256',data);
    var hashArr=Array.from(new Uint8Array(hashBuf));
    return 'sha256$'+hashArr.map(function(b){return ('0'+b.toString(16)).slice(-2)}).join('');
  }
  var h1=0x811c9dc5,h2=0x01000193;
  for(var i=0;i<input.length;i++){
    var c=input.charCodeAt(i);
    h1^=c;h1=Math.imul(h1,0x01000193);
    h2^=(c<<5);h2=Math.imul(h2,0x85ebca6b);
  }
  return 'h256$'+(h1>>>0).toString(16)+(h2>>>0).toString(16);
}

async function verifyAndUpgradeUserPassword(userObj,plainPassword){
  if(!userObj)return false;
  if(userObj.passwordHash && userObj.salt){
    if(String(userObj.passwordHash).indexOf('pbkdf2$')===0){
      return (await hashPassword(plainPassword,userObj.salt))===userObj.passwordHash;
    }
    var legacy=await hashPasswordLegacy(plainPassword,userObj.salt);
    if(legacy!==userObj.passwordHash)return false;
    if(window.crypto&&window.crypto.subtle){
      userObj.salt=generateSalt();
      userObj.passwordHash=await hashPassword(plainPassword,userObj.salt);
      userObj.updatedAt=Date.now();
    }
    return true;
  }
  if(userObj.password && userObj.password===plainPassword){
    var newSalt=generateSalt();
    userObj.salt=newSalt;
    userObj.passwordHash=await hashPassword(plainPassword,newSalt);
    delete userObj.password;
    userObj.updatedAt=Date.now();
    return true;
  }
  return false;
}

function normalizeCloudUrl(url){
  var clean=String(url||'').trim().replace(/\/+$/,'');
  if(!clean)return '';
  if(!/^https?:\/\//i.test(clean))clean='https://'+clean;
  return clean;
}

function safeUserKey(u){
  return String(u||'').trim().toLowerCase().replace(/[^a-z0-9_-]/g,'_');
}

var cloudKey=null,cloudKdfSalt=null;
async function deriveAesKey(password,saltHex){
  if(!(window.crypto&&window.crypto.subtle))return null;
  var base=await crypto.subtle.importKey('raw',new TextEncoder().encode(String(password)),'PBKDF2',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',salt:hexToBytes(saltHex),iterations:PBKDF2_ITER,hash:'SHA-256'},base,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
async function setupCloudKey(password,saltHex){
  cloudKdfSalt=saltHex||generateSalt();
  cloudKey=await deriveAesKey(password,cloudKdfSalt);
  if(!cloudKey)cloudKdfSalt=null;
}
async function encryptUserForCloud(userObj){
  var iv=crypto.getRandomValues(new Uint8Array(12));
  var ct=await crypto.subtle.encrypt({name:'AES-GCM',iv:iv},cloudKey,new TextEncoder().encode(JSON.stringify(userObj)));
  return {v:2,username:userObj.username,updatedAt:userObj.updatedAt||0,kdfSalt:cloudKdfSalt,iv:bytesToB64(iv),ct:bytesToB64(new Uint8Array(ct))};
}
async function decryptCloudUser(remote,key){
  try{
    if(!key)return null;
    var pt=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64ToBytes(remote.iv)},key,b64ToBytes(remote.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  }catch(e){return null}
}
/* Failed-login lockout (device-side speed bump; not a server-side protection) */
function loginLockLeft(){try{var d=JSON.parse(localStorage.getItem('mm_lock')||'{}');return Math.max(0,(d.until||0)-Date.now())}catch(e){return 0}}
function loginFail(){try{var d=JSON.parse(localStorage.getItem('mm_lock')||'{}');d.n=(d.n||0)+1;if(d.n>=5)d.until=Date.now()+Math.min(900000,30000*Math.pow(2,d.n-5));localStorage.setItem('mm_lock',JSON.stringify(d))}catch(e){}}
function loginOk(){try{localStorage.removeItem('mm_lock')}catch(e){}}

/* =========================================================
   NODE.JS + MONGODB BACKEND CLOUD SYNC
   ========================================================= */
function getBackendBaseUrl(){
  var raw=String(APP.cloudUrl||'').trim();
  if(!raw||raw.indexOf('firebaseio.com')!==-1)return 'http://localhost:3000';
  return normalizeCloudUrl(raw);
}

async function pushUserToCloud(username){
  var base=getBackendBaseUrl();
  var userObj=APP.users[username];
  var token=localStorage.getItem('medimind_jwt_token');
  if(!username||!userObj||!token)return;
  try{
    cloudSyncing=true;
    var resp=await fetch(base+'/user/data',{
      method:'PUT',
      headers:{
        'Content-Type':'application/json',
        'Authorization':'Bearer '+token
      },
      body:JSON.stringify({userData:userObj})
    });
    cloudSyncing=false;
    if(resp.ok){
      cloudStatus='Synced to MongoDB at '+fmt12(new Date().toTimeString().slice(0,5));
    }else{
      cloudStatus='Backend sync error (HTTP '+resp.status+').';
    }
  }catch(e){
    log.warn('pushUserToCloud', e);
    cloudSyncing=false;
    cloudStatus='Offline — saved locally. Will sync when online.';
  }
}

async function pullUserFromCloud(username){
  var base=getBackendBaseUrl();
  var token=localStorage.getItem('medimind_jwt_token');
  if(!username||!token)return null;
  try{
    var resp=await fetch(base+'/user/data',{
      method:'GET',
      headers:{
        'Authorization':'Bearer '+token
      }
    });
    if(!resp.ok)return null;
    var data=await resp.json();
    if(data && typeof data==='object' && data.userData){
      return data.userData;
    }
  }catch(e){ log.warn('pullUserFromCloud', e); }
  return null;
}

async function manualCloudSync(){
  if(!APP.currentUser){
    cloudStatus='Please login first to sync with backend.';
    draw();
    return;
  }
  cloudStatus='Syncing with MongoDB backend...';
  draw();
  var remote=await pullUserFromCloud(APP.currentUser);
  var local=APP.users[APP.currentUser];
  if(remote && (!local || (remote.updatedAt||0) > (local.updatedAt||0))){
    APP.users[APP.currentUser]=remote;
    syncActiveProfile();
    saveApp(true);
    cloudStatus='Restored latest data from MongoDB!';
  }else if(local){
    local.updatedAt=Date.now();
    await pushUserToCloud(APP.currentUser);
  }
  draw();
}

function saveCloudUrl(){
  var val=normalizeCloudUrl($('curl').value);
  APP.cloudUrl=val;
  if(val){
    storage.write(STORAGE_KEYS.cloudUrl, val);
  }else{
    storage.remove(STORAGE_KEYS.cloudUrl);
  }
  saveApp(true);
  if(APP.currentUser){
    manualCloudSync();
  }else{
    cloudStatus=val?'Backend URL saved!':'Using default http://localhost:3000';
    draw();
  }
}

var EYE_ON='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
var EYE_OFF='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
function togglePw(id,btn){
  var i=$(id);if(!i)return;
  var show=i.type==='password';
  i.type=show?'text':'password';
  btn.innerHTML=show?EYE_OFF:EYE_ON;
  btn.setAttribute('aria-label',show?'Hide password':'Show password');
}

function authLogoSvg(){
  return '<svg width="46" height="46" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="mediGrad2" x1="6" y1="54" x2="58" y2="10" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#059669"/><stop offset="100%" stop-color="#0d9488"/></linearGradient></defs><path d="M26 15C21 10 11 12 10 22C9 33 21 43 32 52C36 48.5 40 45 43.5 41.5" stroke="url(#mediGrad2)" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><path d="M38 15C42 11 49 12 52 18" stroke="url(#mediGrad2)" stroke-width="4" stroke-linecap="round"/><path d="M25 22C20 24.5 18 30.5 20.5 35.5C23 40.5 29 42.5 34 40C37.5 38.2 39.5 34.5 39.5 30.5" stroke="url(#mediGrad2)" stroke-width="3" stroke-linecap="round"/><path d="M30 25V31L25.5 34" stroke="url(#mediGrad2)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/><path d="M30 11C27.5 11 26 12.8 26 15V18L24.5 19.5H35.5L34 18V15C34 12.8 32.5 11 30 11Z" fill="url(#mediGrad2)"/><circle cx="30" cy="21" r="1.5" fill="url(#mediGrad2)"/><path d="M30 7V8.5M24 9L25 10.2M36 9L35 10.2" stroke="url(#mediGrad2)" stroke-width="2" stroke-linecap="round"/><path d="M47 22H52V28H58V33H52V39H47V33H41V28H47V22Z" fill="#ffffff" stroke="url(#mediGrad2)" stroke-width="3" stroke-linejoin="round"/></svg>';
}

function saveAuthCloudUrl(){
  var val=normalizeCloudUrl($('acurl').value);
  APP.cloudUrl=val;
  if(val)storage.write(STORAGE_KEYS.cloudUrl, val);
  else storage.remove(STORAGE_KEYS.cloudUrl);
  saveApp(true);
  draw();
}

function saveGeminiKey(){
  var k=$('gkey')?$('gkey').value.trim():'';
  APP.geminiKey=k;
  saveApp(true);
  rxStatusMsg=k?'AI Handwriting Reader enabled! Upload or scan a handwritten prescription now.':'AI key removed. Using enhanced local OCR mode.';
  draw();
}

/* Portable JSON Export / Import Backup */
function exportBackupFile(){
  if(!APP.currentUser||!APP.users[APP.currentUser])return;
  var safeCopy=JSON.parse(JSON.stringify(APP.users[APP.currentUser]));
  delete safeCopy.password;
  var payload={
    app:'MEDiMiND',
    exportedAt:new Date().toISOString(),
    user:safeCopy
  };
  var blob=new Blob([JSON.stringify(payload,null,2)],{type:'application/json'});
  var url=URL.createObjectURL(blob);
  var a=document.createElement('a');
  a.href=url;
  a.download='MEDiMiND_Backup_'+APP.currentUser+'.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function importBackupFile(input){
  var file=input.files&&input.files[0];
  if(!file)return;
  var reader=new FileReader();
  reader.onload=function(e){
    try{
      var parsed=JSON.parse(e.target.result);
      var uData=parsed.user||parsed;
      if(!uData||!uData.username||!Array.isArray(uData.profiles)){
        alert('Invalid MEDiMiND backup file.');
        return;
      }
      var uname=uData.username.toLowerCase();
      APP.users[uname]=uData;
      APP.currentUser=uname;
      syncActiveProfile();
      saveApp();
      tab='home';
      draw();
      alert('Backup restored successfully for '+uname+'!');
    }catch(err){
      log.warn('importBackupFile', err);
      alert('Could not read backup file. Please select a valid .json backup.');
    }
  };
  reader.readAsText(file);
}

function $(i){return document.getElementById(i)}
function ul(a){a=Array.isArray(a)?a:(a?[a]:[]);return a.length?'<ul>'+a.map(function(x){return '<li>'+esc(x)+'</li>'}).join('')+'</ul>':'<p class="mu">No information available</p>'}
var DAYS=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'],MON=['January','February','March','April','May','June','July','August','September','October','November','December'];
var tab='home',win=7,iq='',iout='',editSos=false;

function st(m,d){return S.logs[dk(d)+'|'+m.id]||null}
function sched(){return S.meds.filter(function(m){return m.t}).sort(function(a,b){return mins(a.t)-mins(b.t)})}
function tel(p){return 'tel:'+String(p).replace(/[^\d+]/g,'')}
function toggleMenu(open){profMenuOpen=false;menuOpen=(open!==undefined)?open:!menuOpen;draw()}
function go(t,sub){profMenuOpen=false;if(tab==='info'&&t!=='info')stopCamera();if(t!=='home'&&t!=='settings')stopRxCamera();tab=t;if(sub)setTab=sub;menuOpen=false;draw()}
function goSetTab(stName){if(stName!=='rx')stopRxCamera();setTab=stName;draw()}
function mark(id,s){S.logs[dk(new Date())+'|'+id]=s;stopAlarmSound();persist();draw()}
function today(){var n=new Date();return new Date(n.getFullYear(),n.getMonth(),n.getDate())}

function sc(t,s,a){return '<div class="card sc"><div class="sh"><div class="stt">'+t+'</div><div class="s">'+s+'</div></div>'+ul(a)+'</div>'}

/* =========================================================
   BACKGROUND RELIABILITY: WAKE LOCK + CALENDAR
   ========================================================= */
async function manageWakeLock(){
  try{
    if(!('wakeLock' in navigator))return;
    if(APP.alarm.keepAwake && APP.currentUser && document.visibilityState==='visible'){
      if(!wakeLockObj){
        wakeLockObj=await navigator.wakeLock.request('screen');
        wakeLockObj.addEventListener('release',function(){wakeLockObj=null});
      }
    }else if(wakeLockObj){
      await wakeLockObj.release();
      wakeLockObj=null;
    }
  }catch(e){ log.warn('wakeLock', e); }
}

document.addEventListener('visibilitychange',function(){
  if(document.visibilityState==='visible'){
    manageWakeLock();
    check();
  }
});

window.addEventListener('beforeunload',function(e){
  if(!APP.currentUser||!APP.users[APP.currentUser])return;
  var td=today(),k=dk(td),hasPending=false;
  APP.users[APP.currentUser].profiles.forEach(function(prof){
    prof.meds.forEach(function(m){
      if(m.t && !prof.logs[k+'|'+m.id] && mins(m.t)>=nowMin())hasPending=true;
    });
  });
  if(hasPending){
    e.preventDefault();
    e.returnValue='';
  }
});

function downloadCalendarAlarms(){
  if(!APP.currentUser||!S)return;
  var ms=sched();
  if(!ms.length){
    alert('Please add at least one medicine with a scheduled time first.');
    return;
  }
  var now=new Date();
  var y=now.getFullYear(),mo=('0'+(now.getMonth()+1)).slice(-2),da=('0'+now.getDate()).slice(-2);
  var dateStr=y+mo+da;
  var lines=[
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//MEDiMiND//Medical Reminder Service//EN',
    'CALSCALE:GREGORIAN'
  ];
  ms.forEach(function(m,idx){
    var p=m.t.split(':');
    var hh=('0'+p[0]).slice(-2),mm=('0'+(p[1]||'00')).slice(-2);
    var summary='MEDiMiND: Take '+m.n+(m.dose?' ('+m.dose+')':'')+' - '+S.name;
    lines.push(
      'BEGIN:VEVENT',
      'UID:medimind-'+m.id+'-'+idx+'@medimind.local',
      'DTSTAMP:'+dateStr+'T'+hh+mm+'00',
      'DTSTART:'+dateStr+'T'+hh+mm+'00',
      'DURATION:PT5M',
      'RRULE:FREQ=DAILY',
      'SUMMARY:'+summary,
      'DESCRIPTION:Scheduled medicine reminder for '+S.name+' via MEDiMiND.',
      'BEGIN:VALARM',
      'TRIGGER:-PT0M',
      'ACTION:DISPLAY',
      'DESCRIPTION:'+summary,
      'END:VALARM',
      'END:VEVENT'
    );
  });
  lines.push('END:VCALENDAR');
  var blob=new Blob([lines.join('\r\n')],{type:'text/calendar;charset=utf-8'});
  var url=URL.createObjectURL(blob);
  var a=document.createElement('a');
  a.href=url;
  a.download='MEDiMiND_'+S.name.replace(/\s+/g,'_')+'_Alarms.ics';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/* =========================================================
   WHATSAPP, SMS & GMAIL REMINDER MESSAGE BUILDERS
   ========================================================= */
function formatPhoneForWA(raw){
  var digits=String(raw||'').replace(/\D/g,'');
  if(!digits)return '';
  if(digits.length===10)return '91'+digits;
  return digits;
}

function buildReminderText(prof,med){
  var pName=(prof&&prof.name)||'Patient';
  var mName=(med&&med.n)||'Medicine';
  var mDose=(med&&med.dose)?(' ('+med.dose+')'):'';
  var mTime=(med&&med.t)?(' at '+fmt12(med.t)):'';
  return 'MEDiMiND Medicine Reminder\n'
    +'Patient: '+pName+'\n'
    +'Medicine: '+mName+mDose+'\n'
    +'Scheduled Time:'+mTime+'\n'
    +'Please take the medicine on time and mark it as Taken in MEDiMiND.';
}

function getWhatsAppLink(phone,prof,med){
  var waNum=formatPhoneForWA(phone);
  var msg=encodeURIComponent(buildReminderText(prof,med));
  return waNum?('https://wa.me/'+waNum+'?text='+msg):('https://wa.me/?text='+msg);
}

function getSmsLink(prof,med){
  var nums=[prof&&prof.phone,prof&&prof.sos&&prof.sos.cg&&prof.sos.cg.p]
    .map(function(p){return String(p||'').replace(/[^\d+]/g,'')})
    .filter(Boolean);
  var body=encodeURIComponent(buildReminderText(prof,med));
  var to=nums.length?nums.join(','):'';
  return 'sms:'+to+'?body='+body;
}

function getGmailLink(prof,med){
  var emails=[prof&&prof.email,prof&&prof.sos&&prof.sos.cg&&prof.sos.cg.e]
    .map(function(e){return String(e||'').trim()})
    .filter(function(e){return isValidEmail(e)});
  var to=emails.join(',');
  var sub=encodeURIComponent('Medicine Reminder: '+(med?med.n:'Dose')+' for '+(prof?prof.name:'Patient'));
  var body=encodeURIComponent(buildReminderText(prof,med));
  return 'https://mail.google.com/mail/?view=cm&fs=1&to='+encodeURIComponent(to)+'&su='+sub+'&body='+body;
}

function testAllMessageChannels(){
  var sampleMed=sched()[0]||{n:'Paracetamol 650mg',t:'09:00',dose:'1 tablet'};
  var targetPhone=S.phone||(S.sos&&S.sos.cg&&S.sos.cg.p)||'';
  var targetEmail=(isValidEmail(S.email)?S.email:'')||(S.sos&&S.sos.cg&&isValidEmail(S.sos.cg.e)?S.sos.cg.e:'');
  if(!targetPhone&&!targetEmail){
    alert('Please save a valid Mobile Number or Gmail (e.g., name@gmail.com) first!');
    return;
  }
  if(targetPhone){
    window.open(getWhatsAppLink(targetPhone,S,sampleMed),'_blank');
  }else if(targetEmail){
    window.open(getGmailLink(S,sampleMed),'_blank');
  }
}

/* Web Audio Sound Alarm Engine */
function stopCustomAudio(){
  if(customAudioEl){
    try{customAudioEl.pause();customAudioEl.currentTime=0}catch(e){ log.warn('stopCustomAudio', e); }
    customAudioEl=null;
  }
}

function playToneOnce(toneType){
  stopCustomAudio();
  var type=toneType||APP.alarm.tone||'chime';

  if(type==='custom'&&APP.alarm.customData){
    try{
      customAudioEl=new Audio(APP.alarm.customData);
      customAudioEl.play().catch(function(e){ log.warn('customAudio.play', e); });
      return;
    }catch(e){ log.warn('customAudio', e); }
  }

  try{
    var Ctx=window.AudioContext||window.webkitAudioContext;
    if(!Ctx)return;
    if(!audioCtx)audioCtx=new Ctx();
    if(audioCtx.state==='suspended')audioCtx.resume();
    var now=audioCtx.currentTime;

    function playNotes(freqs,step,dur,wave,vol){
      freqs.forEach(function(freq,idx){
        var osc=audioCtx.createOscillator();
        var gain=audioCtx.createGain();
        osc.type=wave||'sine';
        osc.frequency.setValueAtTime(freq,now+idx*step);
        gain.gain.setValueAtTime(0.001,now+idx*step);
        gain.gain.exponentialRampToValueAtTime(vol||0.28,now+idx*step+0.025);
        gain.gain.exponentialRampToValueAtTime(0.001,now+idx*step+dur);
        osc.connect(gain);gain.connect(audioCtx.destination);
        osc.start(now+idx*step);osc.stop(now+idx*step+dur+0.02);
      });
    }

    if(type==='chime'){
      playNotes([523.25,659.25,783.99,1046.50],0.16,0.45,'sine',0.28);
    }else if(type==='bell'){
      playNotes([880,1174.66],0.35,0.65,'triangle',0.32);
    }else if(type==='harp'){
      playNotes([392.00,493.88,587.33,783.99,987.77,1174.66],0.12,0.55,'sine',0.25);
    }else if(type==='pager'){
      playNotes([1318.5,1318.5,1567.98,1318.5],0.15,0.12,'triangle',0.3);
    }else if(type==='marimba'){
      playNotes([587.33,739.99,880.00,739.99,1174.66],0.18,0.22,'sine',0.32);
    }else if(type==='gong'){
      [261.63,329.63,523.25].forEach(function(freq){
        var osc=audioCtx.createOscillator();
        var gain=audioCtx.createGain();
        osc.type='sine';
        osc.frequency.setValueAtTime(freq,now);
        gain.gain.setValueAtTime(0.001,now);
        gain.gain.exponentialRampToValueAtTime(0.22,now+0.05);
        gain.gain.exponentialRampToValueAtTime(0.0008,now+1.6);
        osc.connect(gain);gain.connect(audioCtx.destination);
        osc.start(now);osc.stop(now+1.65);
      });
    }else if(type==='siren'){
      playNotes([880,1174.66,880,1174.66,880,1174.66],0.16,0.14,'sawtooth',0.16);
    }else{
      playNotes([960,960,960,960],0.22,0.16,'square',0.18);
    }
  }catch(e){ log.warn('playToneOnce', e); }
}

function startAlarmSound(profId,medId){
  stopAlarmSound();
  activeAlarmMed={profId:profId,medId:medId};
  if(APP.alarm.enabled){
    playToneOnce(APP.alarm.tone);
    if(APP.alarm.repeat){
      alarmTimer=setInterval(function(){
        if(APP.alarm.enabled)playToneOnce(APP.alarm.tone);
      },3500);
    }
  }
  if(APP.alarm.vibrate&&navigator.vibrate){
    try{navigator.vibrate([400,200,400,200,400])}catch(e){ log.warn('vibrate', e); }
  }
}

function stopAlarmSound(){
  if(alarmTimer){clearInterval(alarmTimer);alarmTimer=null}
  stopCustomAudio();
  activeAlarmMed=null;
  var a=$('alert');
  if(a)a.style.display='none';
}

function markFromAlarm(profId,medId){
  var u=APP.users[APP.currentUser];
  if(u){
    var prof=u.profiles.filter(function(p){return p.id===profId})[0];
    if(prof){
      prof.logs[dk(new Date())+'|'+medId]='taken';
      persist();
    }
  }
  stopAlarmSound();
  draw();
}

function updateAlarmSetting(key,val){
  APP.alarm[key]=val;
  saveApp(true);
  if(key==='keepAwake'){
    manageWakeLock();
    draw();
  }else if(key==='tone'){
    draw();
    if(APP.alarm.enabled)playToneOnce(val);
  }
}

function handleCustomRingtone(input){
  var file=input.files&&input.files[0];
  if(!file)return;
  if(file.size>2.5*1024*1024){
    alert('Please choose an audio file smaller than 2.5 MB.');
    return;
  }
  var reader=new FileReader();
  reader.onload=function(e){
    APP.alarm.customData=e.target.result;
    APP.alarm.customName=file.name;
    APP.alarm.tone='custom';
    saveApp(true);
    draw();
    if(APP.alarm.enabled)playToneOnce('custom');
  };
  reader.readAsDataURL(file);
}

function requestNotifPerm(){
  try{
    if(!('Notification' in window)){alert('Browser notifications are not supported on this browser.');return}
    Notification.requestPermission().then(function(){draw()});
  }catch(e){ log.warn('requestNotifPerm', e); }
}

function testAlarm(){
  playToneOnce(APP.alarm.tone);
  if(APP.alarm.vibrate&&navigator.vibrate){try{navigator.vibrate([300,150,300])}catch(e){ log.warn('vibrate', e); }}
  var sampleMed=sched()[0]||{n:'Sample Medicine',t:'09:00',dose:'1 tablet'};
  var waSelf=getWhatsAppLink(S.phone,S,sampleMed);
  var cgPhone=(S.sos&&S.sos.cg&&S.sos.cg.p)||'';
  var waCg=cgPhone?getWhatsAppLink(cgPhone,S,sampleMed):'';
  var smsHref=getSmsLink(S,sampleMed);
  var gmailHref=getGmailLink(S,sampleMed);

  var a=$('alert');
  a.innerHTML='<div class="alert-box"><div><b>Test Alarm:</b> Sound & reminder alert is working!</div>'
    +'<div class="alert-btns">'
    +'<a class="wa-btn" href="'+waSelf+'" target="_blank">WhatsApp Self</a>'
    +(waCg?'<a class="wa-btn" href="'+waCg+'" target="_blank">WhatsApp Caregiver</a>':'')
    +'<a href="'+smsHref+'">SMS</a>'
    +'<a href="'+gmailHref+'" target="_blank">Gmail</a>'
    +'<button class="stop" data-action="stopAlarm">Dismiss</button>'
    +'</div></div>';
  a.style.display='block';
  try{
    if('Notification' in window&&Notification.permission==='granted'){
      (swReg&&swReg.showNotification)?swReg.showNotification('MEDiMiND Test Alarm',{body:'Your medicine alarm sound & notification is active.',icon:'icon-192.png'}):new Notification('MEDiMiND Test Alarm',{body:'Your medicine alarm sound & notification is active.'});
    }else if('Notification' in window&&Notification.permission==='default'){
      Notification.requestPermission();
    }
  }catch(e){ log.warn('testAlarm notification', e); }
}

document.addEventListener('click',function(){
  try{
    var Ctx=window.AudioContext||window.webkitAudioContext;
    if(Ctx&&!audioCtx)audioCtx=new Ctx();
    if(audioCtx&&audioCtx.state==='suspended')audioCtx.resume();
    manageWakeLock();
  }catch(e){ log.warn('audioCtx resume', e); }
},{once:true});

/* =========================================================
   AUTHENTICATION (BACKEND JWT + LOCAL FALLBACK)
   ========================================================= */
function setAuthMode(m){authMode=m;draw()}

async function handleLogin(){
  var u=$('lu').value.trim().toLowerCase();
  var p=$('lp').value.trim();
  var err=$('aerr');
  if(!u||!p){err.textContent='Please enter both username and password.';err.hidden=false;return}
  var lk=loginLockLeft();
  if(lk>0){err.textContent='Too many wrong attempts. Try again in '+Math.ceil(lk/1000)+' seconds.';err.hidden=false;return}

  authLoading=true;
  err.hidden=true;
  draw();

  var base=getBackendBaseUrl();
  var backendLoginOk=false;
  try{
    var r=await fetch(base+'/login',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:u,password:p})
    });
    if(r.ok){
      var d=await r.json();
      if(d && d.token){
        localStorage.setItem('medimind_jwt_token',d.token);
        backendLoginOk=true;
      }
    }
  }catch(e){ log.warn('backend login', e); }

  var remoteUser=null;
  if(backendLoginOk){
    remoteUser=await pullUserFromCloud(u);
  }
  authLoading=false;

  var localUser=APP.users[u];
  var targetUser=null;

  if(remoteUser && typeof remoteUser==='object'){
    targetUser=remoteUser;
    if(!targetUser.username)targetUser.username=u;
  }else if(backendLoginOk){
    targetUser=localUser||{
      username:u,
      displayName:u,
      updatedAt:Date.now(),
      activeProfileId:null,
      profiles:[defaultProfile(u,'Self')]
    };
  }else if(localUser){
    var localValid=await verifyAndUpgradeUserPassword(localUser,p);
    if(localValid)targetUser=localUser;
  }

  if(!targetUser){
    loginFail();
    draw();
    var e2=$('aerr');
    if(e2){
      e2.textContent='Invalid username or password.';
      e2.hidden=false;
    }
    return;
  }

  loginOk();
  APP.users[u]=targetUser;
  APP.currentUser=u;
  syncActiveProfile();
  saveApp(true);
  if(backendLoginOk)await pushUserToCloud(u);
  manageWakeLock();
  tab='home';
  menuOpen=false;
  profMenuOpen=false;
  draw();
}

async function handleSignup(){
  var name=$('sname').value.trim();
  var phone=$('sphone').value.trim();
  var email=$('semail').value.trim();
  var u=$('su').value.trim().toLowerCase();
  var p=$('sp').value.trim();
  var err=$('aerr');
  if(!name||!u||!p){err.textContent='Please fill in Name, Username, and Password.';err.hidden=false;return}
  if(email && !isValidEmail(email)){err.textContent='Please enter a valid Gmail / Email address (e.g., name@gmail.com).';err.hidden=false;return}
  if(p.length<8){err.textContent='Password must be at least 8 characters.';err.hidden=false;return}

  authLoading=true;
  err.hidden=true;
  draw();

  var base=getBackendBaseUrl();
  try{
    var r=await fetch(base+'/register',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:u,password:p,name:name,phone:phone,email:email})
    });
    if(r.ok){
      var loginResp=await fetch(base+'/login',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({username:u,password:p})
      });
      if(loginResp.ok){
        var loginData=await loginResp.json();
        if(loginData && loginData.token){
          localStorage.setItem('medimind_jwt_token',loginData.token);
        }
      }
    }
  }catch(e){ log.warn('backend register', e); }

  authLoading=false;

  var salt=generateSalt();
  var hashed=(window.crypto&&window.crypto.subtle)?await hashPassword(p,salt):'';
  var firstProf=defaultProfile(name,'Self');
  firstProf.phone=phone;
  firstProf.email=email;

  APP.users[u]={
    username:u,
    displayName:name,
    salt:salt,
    passwordHash:hashed,
    updatedAt:Date.now(),
    activeProfileId:firstProf.id,
    profiles:[firstProf]
  };
  APP.currentUser=u;
  syncActiveProfile();
  saveApp();
  manageWakeLock();
  tab='home';
  menuOpen=false;
  profMenuOpen=false;
  draw();
}

function logout(){
  cloudKey=null;cloudKdfSalt=null;
  localStorage.removeItem('medimind_jwt_token');
  stopAlarmSound();
  stopCamera();
  stopRxCamera();
  menuOpen=false;
  profMenuOpen=false;
  APP.currentUser=null;
  S=null;
  iq='';iout='';editSos=false;scanPreviewUrl='';scanStatusMsg='';detectedWords=[];
  rxPreviewUrl='';rxStatusMsg='';rxItems=[];rxRawText='';
  saveApp(true);
  manageWakeLock();
  draw();
}

function switchProfile(profId){
  if(!APP.currentUser)return;
  if(profId==='__ADD_NEW__'){
    openAddProfileFromMenu();
    return;
  }
  APP.users[APP.currentUser].activeProfileId=profId;
  syncActiveProfile();
  editSos=false;
  persist();
  draw();
}

function toggleProfMenu(force){
  profMenuOpen=(typeof force==='boolean')?force:!profMenuOpen;
  updateHeader();
}

function selectProfileFromMenu(profId){
  profMenuOpen=false;
  switchProfile(profId);
}

function openAddProfileFromMenu(){
  profMenuOpen=false;
  tab='settings';
  setTab='profiles';
  menuOpen=false;
  draw();
  setTimeout(function(){var el=$('npn');if(el)el.focus()},50);
}

document.addEventListener('click',function(e){
  if(profMenuOpen && !e.target.closest('.prof-wrap')){
    profMenuOpen=false;
    updateHeader();
  }
});

document.addEventListener('keydown',function(e){
  if(e.key==='Escape' && profMenuOpen){
    profMenuOpen=false;
    updateHeader();
  }
});

function getInitials(name){
  var parts=String(name||'U').trim().split(/\s+/).filter(Boolean);
  if(!parts.length)return 'U';
  if(parts.length===1)return parts[0].slice(0,2).toUpperCase();
  return (parts[0][0]+parts[parts.length-1][0]).toUpperCase();
}

function addNewProfile(){
  var name=$('npn').value.trim();
  var rel=$('npr').value;
  var age=$('npa').value.trim();
  var phone=$('npp').value.trim();
  var email=$('npe').value.trim();
  var err=$('perr');
  if(!name){err.textContent='Please enter the profile name.';err.hidden=false;return}
  if(email && !isValidEmail(email)){err.textContent='Please enter a valid Gmail / Email address (e.g., name@gmail.com).';err.hidden=false;return}
  var u=APP.users[APP.currentUser];
  var np=defaultProfile(name,rel);
  np.age=age;
  np.phone=phone;
  np.email=email;
  u.profiles.push(np);
  u.activeProfileId=np.id;
  syncActiveProfile();
  persist();
  draw();
}

function deleteProfile(profId){
  var u=APP.users[APP.currentUser];
  if(u.profiles.length<=1)return;
  u.profiles=u.profiles.filter(function(p){return p.id!==profId});
  if(u.activeProfileId===profId)u.activeProfileId=u.profiles[0].id;
  syncActiveProfile();
  persist();
  draw();
}

function authView(){
  var existingList=Object.keys(APP.users);
  var userList=existingList.length?'<datalist id="ulist">'+existingList.map(function(u){return '<option value="'+esc(u)+'">'}).join('')+'</datalist>':'';
  return '<div class="auth-wrap"><div class="card">'
   +'<div style="text-align:center;margin-bottom:16px"><div class="auth-brand"><span class="logo">'+authLogoSvg()+'</span><div class="bn">MED<span>i</span>M<span>i</span>ND</div></div><p class="mu" style="margin:10px 0 0">'+(authMode==='login'?'Sign in to manage medicines & family profiles':'Set up your personal & family medicine tracker')+'</p>'
   +'</div>'
   +'<div class="auth-tabs"><button class="'+(authMode==='login'?'on':'')+'" onclick="setAuthMode(\'login\')">Login</button><button class="'+(authMode==='signup'?'on':'')+'" onclick="setAuthMode(\'signup\')">Sign Up</button></div>'
   +(authMode==='login'
     ?'<label for="lu">Username</label><input id="lu" list="ulist" placeholder="Enter username" autocomplete="username" onkeydown="if(event.key===\'Enter\')handleLogin()">'
      +'<label for="lp">Password / PIN</label><div class="pw-wrap"><input id="lp" type="password" placeholder="Enter password" autocomplete="current-password" onkeydown="if(event.key===\'Enter\')handleLogin()"><button type="button" class="pw-eye" aria-label="Show password" onclick="togglePw(\'lp\',this)">'+EYE_ON+'</button></div>'
      +'<div id="aerr" class="err" hidden></div>'
      +'<button class="p" style="width:100%" '+(authLoading?'disabled':'')+' onclick="handleLogin()">'+(authLoading?'Verifying...':'Login')+'</button>'
     :'<label for="sname">Full Name</label><input id="sname" placeholder="e.g., Samir Padwar">'
      +'<div class="row"><div><label for="sphone">Mobile No. (WhatsApp/SMS)</label><input id="sphone" type="tel" placeholder="e.g., 9876543210"></div>'
      +'<div><label for="semail">Gmail / Email</label><input id="semail" type="email" placeholder="e.g., name@gmail.com"></div></div>'
      +'<label for="su">Choose Username</label><input id="su" placeholder="e.g., samir07" autocomplete="username">'
      +'<label for="sp">Create Password / PIN</label><div class="pw-wrap"><input id="sp" type="password" placeholder="Min 8 characters" autocomplete="new-password" onkeydown="if(event.key===\'Enter\')handleSignup()"><button type="button" class="pw-eye" aria-label="Show password" onclick="togglePw(\'sp\',this)">'+EYE_ON+'</button></div>'
      +'<div id="aerr" class="err" hidden></div>'
      +'<button class="p" style="width:100%" '+(authLoading?'disabled':'')+' onclick="handleSignup()">'+(authLoading?'Encrypting & Creating...':'Create Account')+'</button>')
   +(authMode==='login'?userList:'')
   +'<details class="advanced"'+(authAdvOpen?' open':'')+' ontoggle="authAdvOpen=this.open"><summary>Advanced options</summary>'
   +'<label for="acurl">Cloud Sync Database URL (Optional — for multi-device login)</label>'
   +'<div class="row"><input id="acurl" style="margin:0" placeholder="http://localhost:3000" value="'+esc(APP.cloudUrl)+'">'
   +'<button type="button" onclick="saveAuthCloudUrl()">Save</button></div>'
   +(APP.cloudUrl?'<div class="mu" style="font-size:12px;color:#0d9488;margin-top:4px">Cloud Sync Connected</div>':'<div class="mu" style="font-size:12px;margin-top:4px">Or restore a backup file below:</div>')
   +'<div style="margin-top:8px"><label class="btn" style="width:100%;margin:0;cursor:pointer;font-size:13px">Restore from Backup File (.json)<input type="file" accept=".json,application/json" hidden onchange="importBackupFile(this)"></label></div>'
   +'</details></div></div>';
}

/* Local Built-in Medicine Database */
var MED_DB={
  paracetamol:{
    naam:'Paracetamol (Acetaminophen)',
    brand:'Dolo 650, Crocin, Calpol, Pacimol',
    category:'Analgesic & Antipyretic',
    uses:['Reduces fever (high body temperature)','Relieves mild to moderate pain such as headache, toothache, body ache, and muscle pain'],
    dose:['Adults: 500 mg to 650 mg every 4–6 hours as needed (Maximum 4,000 mg in 24 hours)','Children: Dosage depends strictly on body weight (consult a pediatrician)'],
    common_side_effects:['Mild nausea or stomach upset (rare when taken at recommended doses)'],
    serious_side_effects:['Severe liver damage if taken in overdose or combined with other paracetamol-containing medicines','Allergic skin rash, itching, or swelling of face/throat'],
    avoid:['People with severe liver disease or chronic alcohol use','Do not exceed maximum daily dose'],
    interactions:['Alcohol (increases risk of liver toxicity)','Warfarin (blood thinners)','Other cold/flu medicines containing paracetamol']
  },
  metformin:{
    naam:'Metformin Hydrochloride',
    brand:'Glycomet, Glucophage, Obimet',
    category:'Antidiabetic (Biguanide)',
    uses:['Controls high blood sugar levels in Type 2 Diabetes Mellitus','Improves insulin sensitivity and reduces glucose production in the liver'],
    dose:['Adults: Usually started at 500 mg once or twice daily with meals','Take with food to minimize stomach upset (follow doctor\'s exact prescription)'],
    common_side_effects:['Nausea, vomiting, or stomach ache','Diarrhea or loose stools','Metallic taste in mouth or loss of appetite'],
    serious_side_effects:['Lactic acidosis (rare but serious: unusual muscle pain, trouble breathing, extreme weakness, dizziness)'],
    avoid:['Patients with severe kidney disease or liver impairment','Severe dehydration or acute infections'],
    interactions:['Excessive alcohol','Iodinated contrast dyes used in CT scans','Certain diuretics and steroids']
  },
  pantoprazole:{
    naam:'Pantoprazole',
    brand:'Pan 40, Pantocid, Pantodac',
    category:'Proton Pump Inhibitor (PPI)',
    uses:['Treats acidity, heartburn, and acid reflux (GERD)','Heals stomach and duodenal ulcers','Protects stomach lining from painkiller-induced irritation'],
    dose:['Adults: 40 mg once daily, typically taken 30–60 minutes before breakfast'],
    common_side_effects:['Headache','Mild diarrhea or gas','Nausea or abdominal discomfort'],
    serious_side_effects:['Severe persistent diarrhea','Low magnesium or Vitamin B12 levels with long-term use'],
    avoid:['Hypersensitivity to pantoprazole or similar PPI medicines','Consult doctor if pregnant or breastfeeding'],
    interactions:['Atazanavir / Rilpivirine (HIV medications)','Methotrexate','Ketoconazole or iron supplements (absorption may decrease)']
  },
  azithromycin:{
    naam:'Azithromycin',
    brand:'Azithral 500, Azee 500, Zithromax',
    category:'Macrolide Antibiotic',
    uses:['Treats bacterial infections of the respiratory tract (throat, sinus, bronchitis, pneumonia)','Used for ear infections, skin infections, and certain typhoid/enteric infections'],
    dose:['Adults: Typically 500 mg once daily for 3 to 5 days as prescribed','Complete the full prescribed course even if symptoms improve early'],
    common_side_effects:['Nausea or mild stomach cramps','Diarrhea or loose stools','Headache'],
    serious_side_effects:['Irregular or fast heartbeat (QT prolongation)','Severe allergic skin reaction or yellowing of eyes/skin'],
    avoid:['History of liver problems caused by previous azithromycin use','Patients with known heart rhythm disorders'],
    interactions:['Antacids containing aluminum or magnesium (take 2 hours apart)','Warfarin and certain heart rhythm medications']
  },
  cetirizine:{
    naam:'Cetirizine Hydrochloride',
    brand:'Cetzine, Okacet, Zyrtec, Alerid',
    category:'Antihistamine (Anti-allergic)',
    uses:['Relieves allergy symptoms such as sneezing, runny nose, and watery eyes','Treats skin itching, hives (urticaria), and allergic rashes'],
    dose:['Adults & children 12+ years: 10 mg once daily, preferably in the evening'],
    common_side_effects:['Drowsiness or sleepiness','Dry mouth','Mild fatigue or dizziness'],
    serious_side_effects:['Difficulty urinating','Severe allergic reaction (very rare)'],
    avoid:['Severe kidney impairment (dose adjustment required)','Avoid driving or operating heavy machinery if feeling drowsy'],
    interactions:['Alcohol and sedatives/sleeping pills (increases drowsiness)']
  },
  amoxicillin:{
    naam:'Amoxicillin',
    brand:'Mox 500, Novamox, Augmentin (with Clavulanate)',
    category:'Penicillin Antibiotic',
    uses:['Treats bacterial infections including ear, nose, throat, dental, urinary tract, and chest infections'],
    dose:['Adults: 250 mg to 500 mg every 8 hours, or 500 mg to 875 mg every 12 hours as prescribed'],
    common_side_effects:['Nausea or mild vomiting','Diarrhea','Mild skin rash'],
    serious_side_effects:['Severe allergic reaction (anaphylaxis: swelling, difficulty breathing, hives)','Severe watery or bloody diarrhea'],
    avoid:['Anyone with a known allergy to Penicillin or Cephalosporin antibiotics'],
    interactions:['Methotrexate','Oral anticoagulants (Warfarin)','Allopurinol (increases rash risk)']
  },
  ibuprofen:{
    naam:'Ibuprofen',
    brand:'Brufen 400, Combiflam (with Paracetamol), Advil',
    category:'NSAID (Pain & Inflammation)',
    uses:['Relieves pain, swelling, and inflammation in arthritis, toothache, back pain, and menstrual cramps','Reduces fever'],
    dose:['Adults: 200 mg to 400 mg every 6–8 hours after food (Maximum 1,200 mg/day without medical supervision)'],
    common_side_effects:['Acidity, heartburn, or stomach pain','Nausea or indigestion','Dizziness'],
    serious_side_effects:['Stomach ulcers or gastrointestinal bleeding','Kidney impairment with prolonged high-dose use'],
    avoid:['Active stomach ulcers or history of GI bleeding','Severe kidney, liver, or heart failure','Third trimester of pregnancy'],
    interactions:['Aspirin and other NSAIDs','Blood thinners (Warfarin)','Blood pressure medications (ACE inhibitors, diuretics)']
  },
  atorvastatin:{
    naam:'Atorvastatin',
    brand:'Lipitor, Atorva, Tonact',
    category:'Statin (Cholesterol Lowering)',
    uses:['Lowers bad cholesterol (LDL) and triglycerides in the blood','Reduces risk of heart attack and stroke'],
    dose:['Adults: 10 mg to 40 mg once daily (can be taken any time of day, with or without food)'],
    common_side_effects:['Mild muscle or joint aches','Indigestion or gas','Headache'],
    serious_side_effects:['Unexplained severe muscle pain, tenderness, or weakness (rhabdomyolysis)','Elevated liver enzymes'],
    avoid:['Active liver disease','Pregnancy and breastfeeding'],
    interactions:['Large quantities of grapefruit juice','Certain antibiotics (clarithromycin) and antifungal drugs']
  },
  aspirin:{
    naam:'Aspirin (Acetylsalicylic Acid)',
    brand:'Ecosprin 75, Disprin',
    category:'Antiplatelet / Analgesic',
    uses:['Low dose (75–150 mg): Prevents blood clots, heart attacks, and strokes','Higher dose: Relieves pain and fever'],
    dose:['Cardioprotective dose: 75 mg to 150 mg once daily after food as directed by a cardiologist'],
    common_side_effects:['Stomach irritation or acidity','Easy bruising or mild bleeding'],
    serious_side_effects:['Stomach bleeding (black stools or vomiting blood)','Severe allergic bronchospasm in aspirin-sensitive asthma'],
    avoid:['Children and teenagers recovering from viral fever (risk of Reye\'s syndrome)','Active stomach ulcers or bleeding disorders'],
    interactions:['Other blood thinners (Clopidogrel, Warfarin)','Ibuprofen and other NSAIDs']
  },
  vitaminc:{
    naam:'Vitamin C (Ascorbic Acid)',
    brand:'Limcee 500, Celin 500',
    category:'Dietary Vitamin Supplement',
    uses:['Prevents and treats Vitamin C deficiency','Supports immune health, skin repair, and iron absorption'],
    dose:['Adults: 500 mg once daily (chewable or swallowed with water)'],
    common_side_effects:['Mild acidity or stomach upset at high doses'],
    serious_side_effects:['Kidney stones in people prone to oxalate stones when taken in very high doses'],
    avoid:['History of recurrent kidney stones (avoid megadoses)'],
    interactions:['Aluminum-containing antacids']
  },
  vitaminb12:{
    naam:'Vitamin B12 (Methylcobalamin / Cyanocobalamin)',
    brand:'Neurobion Forte, Methycobal, Nurokind',
    category:'Vitamin Supplement',
    uses:['Treats and prevents Vitamin B12 deficiency and megaloblastic anemia','Supports healthy nerve function, red blood cell production, and energy levels'],
    dose:['Adults: 500 mcg to 1500 mcg once daily after meals, or as prescribed by a doctor'],
    common_side_effects:['Mild stomach upset or headache (rare)'],
    serious_side_effects:['Allergic skin rash or itching (very rare)'],
    avoid:['Known allergy to cobalt or Vitamin B12 preparations','Leber\'s hereditary optic neuropathy'],
    interactions:['Metformin and acid-reducing medicines (PPIs) may lower natural B12 absorption']
  }
};

var MED_ALIASES={
  'dolo':'paracetamol','dolo 650':'paracetamol','crocin':'paracetamol','calpol':'paracetamol','pacimol':'paracetamol','acetaminophen':'paracetamol',
  'glycomet':'metformin','glucophage':'metformin','obimet':'metformin',
  'pan 40':'pantoprazole','pan40':'pantoprazole','pantocid':'pantoprazole','pantodac':'pantoprazole','pan d':'pantoprazole',
  'azithral':'azithromycin','azithral 500':'azithromycin','azee':'azithromycin','azee 500':'azithromycin','zithromax':'azithromycin',
  'cetzine':'cetirizine','okacet':'cetirizine','zyrtec':'cetirizine','alerid':'cetirizine',
  'mox':'amoxicillin','mox 500':'amoxicillin','novamox':'amoxicillin','augmentin':'amoxicillin',
  'brufen':'ibuprofen','brufen 400':'ibuprofen','combiflam':'ibuprofen','advil':'ibuprofen',
  'lipitor':'atorvastatin','atorva':'atorvastatin','tonact':'atorvastatin',
  'ecosprin':'aspirin','ecosprin 75':'aspirin','disprin':'aspirin',
  'limcee':'vitaminc','limcee 500':'vitaminc','celin':'vitaminc','vitamin c':'vitaminc',
  'vitamin b12':'vitaminb12','b12':'vitaminb12','methylcobalamin':'vitaminb12','neurobion':'vitaminb12','nurokind':'vitaminb12','methycobal':'vitaminb12'
};

var INDIAN_RX_DICT=[
  'Dolo 650','Paracetamol','Crocin','Calpol','Metformin','Glycomet','Pan 40','Pantoprazole','Pan-D','Pantocid',
  'Azithromycin','Azithral 500','Augmentin 625','Amoxicillin','Mox 500','Cetirizine','Cetzine','Okacet',
  'Ibuprofen','Brufen 400','Combiflam','Zerodol-P','Zerodol-SP','Aceclofenac','Atorvastatin','Atorva',
  'Ecosprin 75','Aspirin','Clopidogrel','Telma 40','Telmisartan','Amlodipine','Amlokind','Metoprolol',
  'Thyronorm 50','Levothyroxine','Shelcal 500','Calcium','Vitamin D3','Neurobion Forte','Vitamin B12',
  'Limcee 500','Vitamin C','Becosules','Evion 400','Montair LC','Montelukast','Allegra 120','Fexofenadine',
  'Omez 20','Omeprazole','Rantac 150','Ranitidine','Digene','Gelusil','Sinarest','Cheston Cold',
  'Cefixime','Taxim-O 200','Ofloxacin','Norflox TZ','Ondansetron','Emeset 4','Domperidone','Meftal Spas'
];

function editDist(a,b){
  a=a.toLowerCase();b=b.toLowerCase();
  var m=a.length,n=b.length,dp=[];
  for(var i=0;i<=m;i++){dp[i]=[i]}
  for(var j=0;j<=n;j++){dp[0][j]=j}
  for(var i=1;i<=m;i++){
    for(var j=1;j<=n;j++){
      dp[i][j]=Math.min(dp[i-1][j]+1,dp[i][j-1]+1,dp[i-1][j-1]+(a[i-1]===b[j-1]?0:1));
    }
  }
  return dp[m][n];
}

function fuzzyMatchMedicine(token){
  var clean=token.replace(/[^a-zA-Z0-9]/g,'').toLowerCase();
  if(clean.length<4)return '';
  var norm=clean.replace(/0/g,'o').replace(/1/g,'l').replace(/5/g,'s');
  var best='',bestScore=99;
  INDIAN_RX_DICT.forEach(function(med){
    var mFirst=med.split(' ')[0].toLowerCase();
    var d=editDist(norm,mFirst);
    var maxAllowed=mFirst.length>=7?2:1;
    if(d<=maxAllowed && d<bestScore){
      bestScore=d;
      best=med;
    }
  });
  return best;
}

function findLocalMed(q){
  var clean=q.toLowerCase().replace(/[^a-z0-9\s]/g,' ').replace(/\s+/g,' ').trim();
  if(MED_DB[clean])return MED_DB[clean];
  if(MED_ALIASES[clean])return MED_DB[MED_ALIASES[clean]];
  var noDosage=clean.replace(/\b\d+\s*(mg|ml|mcg|g)?\b/g,'').trim();
  if(MED_DB[noDosage])return MED_DB[noDosage];
  if(MED_ALIASES[noDosage])return MED_DB[MED_ALIASES[noDosage]];
  for(var k in MED_ALIASES){if(clean.indexOf(k)!==-1)return MED_DB[MED_ALIASES[k]]}
  for(var d in MED_DB){if(clean.indexOf(d)!==-1)return MED_DB[d]}
  return null;
}

function splitPoints(arr,max){
  if(!arr||!arr.length)return[];
  var text=arr[0].replace(/\s+/g,' ').trim();
  var parts=text.split(/\.\s+(?=[A-Z])/).map(function(s){return s.replace(/\.$/,'').trim()}).filter(function(s){return s.length>12&&s.length<240});
  return parts.slice(0,max||4);
}

function renderMedCard(r,fallbackName){
  var ser=Array.isArray(r.serious_side_effects)&&r.serious_side_effects.length;
  var ageNote=(S.age&&Number(S.age)>=60)?'<div class="disc" style="background:#f0fdf4;color:#0f172a;border-color:#a7f3d0"><b>Age Note ('+esc(S.age)+' yrs):</b> Older adults may be more sensitive to standard doses. Confirm dosage with your doctor.</div>':'';
  return '<div class="card"><div class="mhl"><div><div class="ey">Medicine summary</div><div class="mnm">'+esc(r.naam||fallbackName)+'</div>'+(r.brand?'<div class="mu">Common brands: '+esc(r.brand)+'</div>':'')+'</div>'+(r.category?'<span class="badge b-ac">'+esc(r.category)+'</span>':'')+'</div></div>'
   +ageNote
   +'<div class="sg">'+sc('Uses','What it is used for',r.uses)+sc('Dosage (general)','Typical dose',r.dose)+sc('Common side effects','Mild side effects',r.common_side_effects)+sc('Who should avoid','Precautions & contraindications',r.avoid)+'</div>'
   +(ser?'<div class="serious"><div class="sh"><div class="stt">Serious side effects</div><div class="s" style="color:inherit">Seek immediate medical attention</div></div>'+ul(r.serious_side_effects)+'</div>':'')
   +sc('Interactions','Do not take together with',r.interactions)
   +'<div class="disc"><b>Important:</b> This is general educational information. Always consult your doctor or pharmacist regarding exact dosage and usage. Seek immediate medical help in an emergency.</div>';
}

/* =========================================================
   AI VISION + CONTRAST-ENHANCED HANDWRITING PRESCRIPTION OCR
   ========================================================= */
function enhanceImageForOCR(dataUrl){
  return new Promise(function(resolve){
    var img=new Image();
    img.onload=function(){
      try{
        var scale=img.width<1200?1.5:1;
        var w=Math.round(img.width*scale),h=Math.round(img.height*scale);
        var c=document.createElement('canvas');
        c.width=w;c.height=h;
        var ctx=c.getContext('2d');
        ctx.drawImage(img,0,0,w,h);
        var imgData=ctx.getImageData(0,0,w,h);
        var d=imgData.data;
        for(var i=0;i<d.length;i+=4){
          var gray=0.299*d[i]+0.587*d[i+1]+0.114*d[i+2];
          var boosted=(gray-128)*1.55+128;
          boosted=boosted<0?0:boosted>255?255:boosted;
          d[i]=d[i+1]=d[i+2]=boosted;
        }
        ctx.putImageData(imgData,0,0);
        resolve(c.toDataURL('image/jpeg',0.92));
      }catch(e){
        log.warn('enhanceImageForOCR', e);
        resolve(dataUrl);
      }
    };
    img.onerror=function(){resolve(dataUrl)};
    img.src=dataUrl;
  });
}

async function readHandwritingWithGemini(dataUrl){
  var key=String(APP.geminiKey||'').trim();
  if(!key)return null;
  try{
    var match=dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if(!match)return null;
    var mime=match[1],b64=match[2];
    var prompt='You are an expert medical pharmacist reading a doctor\'s handwritten or printed prescription image. '
      +'Extract every prescribed medicine, its dose (e.g. "1 tablet", "5ml", "500mg"), and its 24-hour schedule time(s) based on frequency (e.g. OD/morning -> ["09:00"], BD/1-0-1/twice -> ["09:00","21:00"], TDS/1-1-1/thrice -> ["09:00","14:00","21:00"], HS/0-0-1/night -> ["21:30"]). '
      +'Return ONLY a valid JSON array of objects with exact keys: [{"n":"Medicine Name","dose":"1 tablet","t":"09:00"}]. If multiple times per day, create separate objects for each time. Do not include markdown fences or extra text.';

    var resp=await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key='+encodeURIComponent(key),{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        contents:[{
          parts:[
            {text:prompt},
            {inline_data:{mime_type:mime,data:b64}}
          ]
        }],
        generationConfig:{temperature:0.1}
      })
    });
    if(!resp.ok)return null;
    var json=await resp.json();
    var txt=json&&json.candidates&&json.candidates[0]&&json.candidates[0].content&&json.candidates[0].content.parts&&json.candidates[0].content.parts[0]&&json.candidates[0].content.parts[0].text;
    if(!txt)return null;
    var cleanJson=txt.replace(/```json/gi,'').replace(/```/g,'').trim();
    var arr=JSON.parse(cleanJson);
    if(Array.isArray(arr)&&arr.length){
      return arr.map(function(item){
        return {
          n:String(item.n||'').trim(),
          t:/^\d{2}:\d{2}$/.test(String(item.t||''))?String(item.t):'09:00',
          dose:String(item.dose||'1 tablet').trim()
        };
      }).filter(function(x){return x.n});
    }
  }catch(e){ log.warn('readHandwritingWithGemini', e); }
  return null;
}

async function startRxCamera(){
  if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){
    rxStatusMsg='Camera is not supported in this browser. Please click "Upload Prescription".';
    draw();
    return;
  }
  try{
    rxCamStream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'}});
    rxCamOpen=true;
    rxStatusMsg='Align the doctor\'s prescription clearly and click Capture.';
    draw();
    setTimeout(function(){
      var v=$('rxVid');
      if(v&&rxCamStream){v.srcObject=rxCamStream;v.play();}
    },50);
  }catch(e){
    log.warn('startRxCamera', e);
    rxCamOpen=false;
    rxStatusMsg='Camera permission denied or unavailable. Please click "Upload Prescription".';
    draw();
  }
}

function stopRxCamera(){
  if(rxCamStream){
    try{rxCamStream.getTracks().forEach(function(t){t.stop()})}catch(e){ log.warn('stopRxCamera', e); }
    rxCamStream=null;
  }
  rxCamOpen=false;
}

function captureRxPhoto(){
  var v=$('rxVid');
  if(!v||!v.videoWidth)return;
  var canvas=document.createElement('canvas');
  canvas.width=v.videoWidth;
  canvas.height=v.videoHeight;
  canvas.getContext('2d').drawImage(v,0,0);
  var dataUrl=canvas.toDataURL('image/jpeg',0.92);
  stopRxCamera();
  processPrescriptionImage(dataUrl);
}

function handleRxUpload(input){
  var file=input.files&&input.files[0];
  if(!file)return;
  stopRxCamera();
  var reader=new FileReader();
  reader.onload=function(e){
    processPrescriptionImage(e.target.result);
  };
  reader.readAsDataURL(file);
}

function parsePrescriptionLines(rawText){
  var lines=rawText.split(/\r?\n/).map(function(l){return l.trim()}).filter(Boolean);
  var generated=[];
  var ignoreHeader=/^(dr\.|doctor|clinic|hospital|patient|name|age|date|address|phone|mob|reg|rx|diagnosis|advice|signature|follow\s*up)/i;

  lines.forEach(function(line){
    if(ignoreHeader.test(line))return;
    var low=line.toLowerCase();

    var hasPrefix=/\b(tab|tablet|cap|capsule|syp|syrup|inj|drop|drops|oint|gel)\b/i.test(line);
    var hasStrength=/\b\d+\s*(mg|ml|mcg|gm|g)\b/i.test(line);
    var hasFreq=/\b(od|bd|bid|tds|tid|qid|hs|sos|morning|afternoon|evening|night|breakfast|lunch|dinner|daily|twice|thrice|1-0-1|1-1-1|1-0-0|0-0-1|0-1-0)\b/i.test(line);

    var matchedMed='';
    for(var a in MED_ALIASES){
      if(low.indexOf(a)!==-1){matchedMed=a.charAt(0).toUpperCase()+a.slice(1);break;}
    }
    if(!matchedMed){
      for(var d in MED_DB){
        if(low.indexOf(d)!==-1){matchedMed=d.charAt(0).toUpperCase()+d.slice(1);break;}
      }
    }
    if(!matchedMed){
      var tokens=line.split(/[\s\-\/\(\),\.]+/);
      for(var ti=0;ti<tokens.length;ti++){
        var fuzzy=fuzzyMatchMedicine(tokens[ti]);
        if(fuzzy){matchedMed=fuzzy;break;}
      }
    }

    if(!hasPrefix && !hasStrength && !hasFreq && !matchedMed)return;

    var medName=matchedMed;
    if(!medName){
      var cleaned=line
        .replace(/^\d+[\.\)]\s*/,'')
        .replace(/\b(tab|tablet|tablets|cap|capsule|capsules|syp|syrup|inj|drop|drops)\.?\s*/gi,'')
        .split(/\b(od|bd|bid|tds|tid|qid|hs|sos|once|twice|thrice|morning|afternoon|night|after|before|for\s+\d+|1-0-1|1-1-1|1-0-0|0-0-1|0-1-0)\b/i)[0]
        .replace(/[^a-zA-Z0-9\s\-\+]/g,' ')
        .replace(/\s+/g,' ')
        .trim();
      if(cleaned.length>=3)medName=cleaned.slice(0,36);
    }
    if(!medName)return;

    var doseMatch=line.match(/\b(\d+(?:\.\d+)?\s*(?:tab|tablet|cap|ml|drop|drops|puff|tsp)|half\s*tab)\b/i);
    var dose=doseMatch?doseMatch[1]:'1 tablet';
    if(/\b(before\s*food|before\s*meal|empty\s*stomach|bf)\b/i.test(line))dose+=' (Before food)';
    else if(/\b(after\s*food|after\s*meal|pc)\b/i.test(line))dose+=' (After food)';

    var times=[];
    if(/\b1-1-1\b|\b(tds|tid|thrice|three\s*times)\b/i.test(line)){
      times=['09:00','14:00','21:00'];
    }else if(/\b1-0-1\b|\b(bd|bid|twice|two\s*times)\b/i.test(line)){
      times=['09:00','21:00'];
    }else if(/\b0-0-1\b|\b(hs|night|bedtime|dinner)\b/i.test(line)){
      times=['21:30'];
    }else if(/\b0-1-0\b|\b(afternoon|lunch|noon)\b/i.test(line)){
      times=['13:30'];
    }else if(/\b(evening)\b/i.test(line)){
      times=['18:00'];
    }else{
      times=['09:00'];
    }

    times.forEach(function(tm){
      generated.push({n:medName,t:tm,dose:dose});
    });
  });

  if(!generated.length){
    var allWords=rawText.split(/[\s\-\/\(\),\.]+/);
    var seenFuzzy={};
    allWords.forEach(function(w){
      var fm=fuzzyMatchMedicine(w);
      if(fm && !seenFuzzy[fm]){
        seenFuzzy[fm]=1;
        generated.push({n:fm,t:'09:00',dose:'1 tablet'});
      }
    });
  }

  return generated;
}

async function processPrescriptionImage(dataUrl){
  rxConfirmed=false;
  rxPreviewUrl=dataUrl;
  rxItems=[];
  rxRawText='';
  rxStatusMsg=APP.geminiKey
    ?'Reading doctor\'s handwriting with AI Vision... Please wait...'
    :'Enhancing image contrast & scanning prescription text... Please wait...';
  draw();

  if(APP.geminiKey){
    var aiItems=await readHandwritingWithGemini(dataUrl);
    if(aiItems && aiItems.length){
      rxItems=aiItems;
      rxStatusMsg='AI Vision read '+aiItems.length+' scheduled dose(s) from prescription! Review or edit times below, then click Save.';
      draw();
      return;
    }
  }

  if(typeof Tesseract==='undefined'){
    rxStatusMsg='OCR engine could not load (please check internet connection).';
    draw();
    return;
  }

  try{
    var enhancedUrl=await enhanceImageForOCR(dataUrl);
    var res=await Tesseract.recognize(enhancedUrl,'eng');
    rxRawText=(res&&res.data&&res.data.text)||'';
    var parsed=parsePrescriptionLines(rxRawText);
    if(parsed.length){
      rxItems=parsed;
      rxStatusMsg='Found '+parsed.length+' scheduled dose(s)! For cursive doctor handwriting, add a free AI Vision Key below for 99% accuracy.';
    }else{
      rxItems=[{n:'',t:'09:00',dose:'1 tablet'}];
      rxStatusMsg='Handwriting was too cursive for standard OCR. Enter medicines manually below or add a free Gemini AI Key for handwriting reading:';
    }
  }catch(e){
    log.warn('processPrescriptionImage', e);
    rxStatusMsg='Could not scan image. Please try a clearer, brighter photo of the prescription.';
  }
  draw();
}

var rxConfirmed=false;
function rxUnconfirm(){
  rxConfirmed=false;
  var c=$('rxok'),b=$('rxsave');
  if(c)c.checked=false;
  if(b)b.disabled=true;
}
function rxToggleConfirm(el){
  rxConfirmed=el.checked;
  var b=$('rxsave');
  if(b)b.disabled=!rxConfirmed;
}
function updateRxItem(idx,field,val){
  if(rxItems[idx])rxItems[idx][field]=val;
  rxUnconfirm();
}

function updateRxTime12(idx){
  if(rxItems[idx])rxItems[idx].t=read12HourPicker('rx_'+idx);
  rxUnconfirm();
}

function addRxBlankRow(){
  rxConfirmed=false;
  rxItems.push({n:'',t:'09:00',dose:'1 tablet'});
  draw();
}

function removeRxRow(idx){
  rxConfirmed=false;
  rxItems.splice(idx,1);
  draw();
}

function saveRxSchedule(){
  if(!rxConfirmed){alert('Please tick the box to confirm you have checked every medicine name, dose and time against your prescription.');return;}
  var valid=rxItems.filter(function(item){return item.n&&item.n.trim()});
  if(!valid.length){
    alert('Please enter at least one medicine name before saving.');
    return;
  }
  var baseId=Date.now();
  valid.forEach(function(item,idx){
    S.meds.push({
      id:baseId+idx,
      n:item.n.trim(),
      dose:(item.dose||'').trim(),
      t:item.t||'09:00',
      c:baseId+idx
    });
  });
  persist();
  try{if('Notification' in window&&Notification.permission==='default')Notification.requestPermission()}catch(e){ log.warn('notification perm', e); }
  clearRx();
  tab='home';
  draw();
}

function clearRx(){
  rxConfirmed=false;
  stopRxCamera();
  rxPreviewUrl='';
  rxStatusMsg='';
  rxItems=[];
  rxRawText='';
  draw();
}

function renderPrescriptionWidget(){
  var body='';
  if(rxCamOpen){
    body='<div class="scan-box" style="margin-top:10px;margin-bottom:0"><video id="rxVid" class="scan-video" autoplay playsinline></video>'
      +'<div class="row"><button class="p" onclick="captureRxPhoto()">Capture Prescription</button><button onclick="clearRx()">Cancel</button></div>'
      +(rxStatusMsg?'<div class="scan-status">'+esc(rxStatusMsg)+'</div>':'')
      +'</div>';
  }else if(rxPreviewUrl||rxStatusMsg){
    var rowsHtml='';
    if(rxItems.length){
      rowsHtml='<div class="rx-card"><div style="font-weight:700;font-size:13px;margin-bottom:8px;color:#0f172a">Generated Schedule (12-Hour AM/PM):</div>'
        +rxItems.map(function(it,idx){
          return '<div class="rx-row">'
            +'<input placeholder="Medicine name" value="'+esc(it.n)+'" oninput="updateRxItem('+idx+',\'n\',this.value)">'
            +render12HourPicker('rx_'+idx,it.t,'updateRxTime12('+idx+')')
            +'<input placeholder="Dose (e.g. 1 tab)" value="'+esc(it.dose)+'" oninput="updateRxItem('+idx+',\'dose\',this.value)">'
            +'<button style="padding:7px 10px;color:#b91c1c" onclick="removeRxRow('+idx+')" title="Remove">Remove</button>'
            +'</div>';
        }).join('')
        +'<div class="disc" style="margin-top:10px"><b>Check carefully:</b> scanning can misread names, doses or times. Compare every row with your prescription before saving. A wrong dose can be harmful.</div>'
        +'<label style="display:flex;gap:8px;align-items:flex-start;margin:8px 0;font-size:13px;color:#0f172a"><input id="rxok" type="checkbox" style="width:auto;margin:3px 0 0" '+(rxConfirmed?'checked ':'')+'onchange="rxToggleConfirm(this)">I have checked every medicine name, dose and time against my prescription.</label>'
        +'<div class="row" style="margin-top:8px">'
        +'<button type="button" onclick="addRxBlankRow()">Add Row</button>'
        +'<button type="button" class="p" id="rxsave" '+(rxConfirmed?'':'disabled ')+'onclick="saveRxSchedule()">Save All to Schedule ('+rxItems.length+')</button>'
        +'</div></div>';
    }
    body='<div class="scan-box" style="margin-top:10px;margin-bottom:0">'
      +(rxPreviewUrl?'<img src="'+rxPreviewUrl+'" class="scan-preview" alt="Prescription preview">':'')
      +(rxStatusMsg?'<div class="scan-status">'+esc(rxStatusMsg)+'</div>':'')
      +rowsHtml
      +'<div style="text-align:right;margin-top:8px"><button style="padding:4px 10px;font-size:12px" onclick="clearRx()">Clear Prescription</button></div>'
      +'</div>';
  }

  return '<div class="card">'
   +'<div class="shd"><b>Upload Doctor\'s Prescription</b><span class="badge b-ac">'+(APP.geminiKey?'AI Vision Active':'Smart OCR + Fuzzy Match')+'</span></div>'
   +'<p class="mu" style="margin:0 0 10px">Upload or scan your prescription to automatically create medicine reminders for <b>'+esc(S.name||'this profile')+'</b>.</p>'
   +'<div class="row">'
   +'<label class="btn p" style="margin:0;cursor:pointer">Upload Prescription<input type="file" accept="image/*" hidden onchange="handleRxUpload(this)"></label>'
   +'<button type="button" onclick="startRxCamera()">Scan with Camera</button>'
   +'</div>'
   +body
   +'<div class="ai-key-box">'
   +'<label for="gkey" style="margin-bottom:4px"><b>Doctor Handwriting AI Reader (Optional Free Gemini API Key)</b></label>'
   +'<div class="mu" style="font-size:12px;margin-bottom:6px">Standard OCR works best on printed prescriptions. For difficult handwritten doctor notes, paste a free API key from <b>aistudio.google.com</b>. <b>Privacy:</b> with a key saved, your prescription photo is sent to Google for reading; without a key it stays on this device. The key is stored in this browser only, so do not use it on a shared device:</div>'
   +'<div class="row"><input id="gkey" type="password" style="margin:0" placeholder="AIzaSy..." value="'+esc(APP.geminiKey)+'">'
   +'<button type="button" onclick="saveGeminiKey()">Save Key</button></div>'
   +'</div>'
   +'</div>';
}

/* Info Tab Camera Scanner & Image Upload OCR Functions */
async function startCamera(){
  if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){
    scanStatusMsg='Camera is not supported in this browser. Please use "Upload Image".';
    draw();
    return;
  }
  try{
    camStream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'}});
    camOpen=true;
    scanStatusMsg='Point camera at the medicine strip or label, then click Capture.';
    draw();
    setTimeout(function(){
      var v=$('scanVid');
      if(v&&camStream){v.srcObject=camStream;v.play();}
    },50);
  }catch(e){
    log.warn('startCamera', e);
    camOpen=false;
    scanStatusMsg='Camera permission denied or unavailable. Please use "Upload Image".';
    draw();
  }
}

function stopCamera(){
  if(camStream){
    try{camStream.getTracks().forEach(function(t){t.stop()})}catch(e){ log.warn('stopCamera', e); }
    camStream=null;
  }
  camOpen=false;
}

function closeScanner(){
  stopCamera();
  scanStatusMsg='';
  draw();
}

function capturePhoto(){
  var v=$('scanVid');
  if(!v||!v.videoWidth)return;
  var canvas=document.createElement('canvas');
  canvas.width=v.videoWidth;
  canvas.height=v.videoHeight;
  canvas.getContext('2d').drawImage(v,0,0);
  var dataUrl=canvas.toDataURL('image/jpeg',0.9);
  stopCamera();
  processMedicineImage(dataUrl);
}

function handleImageUpload(input){
  var file=input.files&&input.files[0];
  if(!file)return;
  stopCamera();
  var reader=new FileReader();
  reader.onload=function(e){
    processMedicineImage(e.target.result);
  };
  reader.readAsDataURL(file);
}

async function processMedicineImage(dataUrl){
  scanPreviewUrl=dataUrl;
  detectedWords=[];
  scanStatusMsg='Scanning medicine label text (OCR)... Please wait...';
  draw();

  if(typeof Tesseract==='undefined'){
    scanStatusMsg='OCR library could not load (check internet connection). Please type the medicine name manually above.';
    draw();
    return;
  }

  try{
    var enhancedUrl=await enhanceImageForOCR(dataUrl);
    var res=await Tesseract.recognize(enhancedUrl,'eng');
    var rawText=(res&&res.data&&res.data.text)||'';
    var cleanText=rawText.replace(/[^a-zA-Z0-9\s\-]/g,' ').replace(/\s+/g,' ').trim();

    if(!cleanText){
      scanStatusMsg='Could not read clear text from this image. Try a clearer, well-lit photo.';
      draw();
      return;
    }

    var matchedName='';
    var lower=cleanText.toLowerCase();
    var sortedAliases=Object.keys(MED_ALIASES).sort(function(a,b){return b.length-a.length});
    for(var i=0;i<sortedAliases.length;i++){
      if(lower.indexOf(sortedAliases[i])!==-1){matchedName=sortedAliases[i];break;}
    }
    if(!matchedName){
      var sortedMeds=Object.keys(MED_DB).sort(function(a,b){return b.length-a.length});
      for(var j=0;j<sortedMeds.length;j++){
        if(lower.indexOf(sortedMeds[j])!==-1){matchedName=sortedMeds[j];break;}
      }
    }

    var stopWords={tablets:1,tablet:1,capsules:1,capsule:1,syrup:1,strips:1,strip:1,batch:1,mfg:1,exp:1,date:1,mrp:1,price:1,store:1,cool:1,dry:1,place:1,keep:1,out:1,reach:1,children:1,dose:1,dosage:1,directed:1,physician:1,doctor:1,india:1,ltd:1,pvt:1,pharma:1,limited:1,composition:1,each:1,film:1,coated:1,contains:1,cure:1,care:1,core:1};
    var words=cleanText.split(' ').filter(function(w){
      return w.length>=4 && /^[a-zA-Z]/.test(w) && !stopWords[w.toLowerCase()];
    });
    var seen={};
    detectedWords=words.filter(function(w){
      var lw=w.toLowerCase();
      if(seen[lw])return false;
      seen[lw]=1;
      return true;
    }).slice(0,8);

    if(!matchedName){
      for(var wi=0;wi<detectedWords.length;wi++){
        var fm=fuzzyMatchMedicine(detectedWords[wi]);
        if(fm){matchedName=fm;break;}
      }
    }

    if(matchedName){
      iq=matchedName.replace(/\b\w/g,function(c){return c.toUpperCase()});
      scanStatusMsg='Detected medicine: "'+iq+'". Fetching details...';
      draw();
      lookup();
    }else if(detectedWords.length){
      iq=detectedWords[0];
      scanStatusMsg='Text detected! Searching "'+iq+'" (or tap another detected word below):';
      draw();
      lookup();
    }else{
      scanStatusMsg='Scanned text: "'+cleanText.slice(0,60)+'...". Enter the medicine name above to search.';
      draw();
    }
  }catch(e){
    log.warn('processMedicineImage', e);
    scanStatusMsg='Error scanning image. Please try another photo or type the name manually.';
    draw();
  }
}

function clearScan(){
  stopCamera();
  scanPreviewUrl='';
  scanStatusMsg='';
  detectedWords=[];
  draw();
}

function calc(days){var ms=sched(),td=today(),t=0,e=0,i,d;
  ms.forEach(function(m){for(var i=0;i<days;i++){var d=new Date(td);d.setDate(d.getDate()-i);if(!counts(m,i,d))continue;e++;if(st(m,d)==='taken')t++}});
  var s=0;for(i=0;i<365;i++){d=new Date(td);d.setDate(d.getDate()-i);var ex=ms.filter(function(m){return counts(m,i,d)});if(!ex.length){if(i===0)continue;break}if(ex.every(function(m){return st(m,d)==='taken'}))s++;else break}
  return{t:t,e:e,s:s}}

function home(){
  var now=new Date(),ms=sched(),td=today(),h=now.getHours(),hi=h<12?'Good morning':h<17?'Good afternoon':'Good evening';
  var taken=ms.filter(function(m){return st(m,td)==='taken'}).length;
  var nx=ms.filter(function(m){return !st(m,td)})[0],c=calc(7),pct=c.e?Math.round(c.t*100/c.e):0,prog=ms.length?Math.round(taken*100/ms.length):0;
  var next;
  if(!ms.length)next='<div class="card next"><div class="ey">Next dose</div><div style="font-size:18px;font-weight:700;margin:6px 0 4px">No medicines scheduled for '+esc(S.name||'this profile')+'</div><p class="mu" style="margin:0 0 12px">Upload a doctor\'s prescription or add medicines in Settings.</p><div class="links"><button class="p" onclick="go(\'settings\',\'meds\')">Add Medicine</button><button onclick="go(\'settings\',\'rx\')">Upload Prescription</button></div></div>';
  else if(!nx)next='<div class="card next"><div class="shd"><span class="ey">Next dose</span><span class="badge b-ok">Complete</span></div><div style="font-size:18px;font-weight:700">All medicines for today are done</div><p class="mu" style="margin:4px 0 0">Today\'s schedule is complete.</p></div>';
  else{var over=mins(nx.t)<nowMin();
    var waSelf=getWhatsAppLink(S.phone,S,nx);
    var cgPhone=(S.sos&&S.sos.cg&&S.sos.cg.p)||'';
    var waCg=cgPhone?getWhatsAppLink(cgPhone,S,nx):'';
    next='<div class="card next"><div class="shd"><span class="ey">Next dose</span><span class="badge '+(over?'b-wr':'b-ac')+'">'+(over?'Overdue':'Upcoming')+'</span></div><div class="nm">'+esc(nx.n)+'</div><div class="mu">'+fmt12(nx.t)+(nx.dose?' • '+esc(nx.dose):'')+'</div><div class="links" style="margin-top:14px">'
      +'<button class="p" onclick="mark('+nx.id+',\'taken\')">Mark as taken</button>'
      +'<button onclick="mark('+nx.id+',\'skipped\')">Skip</button>'
      +'<a class="btn wa-chip" href="'+waSelf+'" target="_blank">WhatsApp Me</a>'
      +(waCg?'<a class="btn wa-chip" href="'+waCg+'" target="_blank">Caregiver</a>':'')
      +'<a class="btn" href="'+getGmailLink(S,nx)+'" target="_blank">Gmail</a>'
      +'</div></div>'}

  var rows=ms.map(function(m){var s=st(m,td);
    var quickAlerts='<a class="btn mini-btn wa-chip" href="'+getWhatsAppLink(S.phone,S,m)+'" target="_blank">WhatsApp</a>'
      +'<a class="btn mini-btn" href="'+getSmsLink(S,m)+'">SMS</a>'
      +'<a class="btn mini-btn" href="'+getGmailLink(S,m)+'" target="_blank">Gmail</a>';
    var r=s?'<span class="links"><span class="badge '+(s==='taken'?'b-ok':'b-am')+'">'+(s==='taken'?'Taken':'Skipped')+'</span>'+quickAlerts+'</span>'
      :'<span class="links"><button class="mini-btn" onclick="mark('+m.id+',\'taken\')">Taken</button><button class="mini-btn" onclick="mark('+m.id+',\'skipped\')">Skip</button>'+quickAlerts+'</span>';
    return '<div class="r"><div class="tm">'+fmt12(m.t)+'</div><div onclick="look('+m.id+')" style="cursor:pointer"><div style="font-weight:600">'+esc(m.n)+'</div><div class="mu">'+(m.dose?esc(m.dose):'No dose set')+'</div></div><div>'+r+'</div></div>'}).join('');

  return (saveError?'<div class="err" style="margin-bottom:10px">'+esc(saveError)+'</div>':'')
   +'<div style="margin-bottom:16px">'
   +'<div class="ey">'+DAYS[now.getDay()]+', '+MON[now.getMonth()]+' '+now.getDate()+', '+now.getFullYear()+'</div>'
   +'<h2 class="pt">'+hi+(S.name?', '+esc(S.name):'')+'</h2>'
   +'<div class="active-prof-tag"><span class="active-prof-dot"></span>Active Profile: '+esc(S.name||'Default')+'</div>'
   +'</div>'
   +next
   +'<div class="kpis"><div class="card"><div class="ey">Today</div><div class="kv">'+taken+'/'+ms.length+'</div><div class="bar"><i style="width:'+prog+'%"></i></div></div><div class="card"><div class="ey">7-day adherence</div><div class="kv">'+pct+'%</div><div class="mu">'+c.t+' of '+c.e+' doses</div></div><div class="card"><div class="ey">Current streak</div><div class="kv">'+c.s+' days</div><div class="mu">All doses taken</div></div></div>'
   +'<div class="card sch"><div class="shd"><b>Today\'s schedule</b><span class="mu">'+ms.length+' doses</span></div>'+(rows||'<p class="mu" style="margin:0">No medicines added yet. Go to Settings to add medicines or upload a prescription.</p>')+'</div>'
   +'<div class="links"><button onclick="go(\'settings\',\'rx\')">Upload Prescription</button><button onclick="go(\'reports\')">View report</button><button onclick="go(\'info\')">Medicine information</button><button onclick="go(\'emerg\')">Emergency contacts</button></div>';
}

function counts(m,i,d){var c=new Date(m.c||Date.now()),cd=new Date(c.getFullYear(),c.getMonth(),c.getDate());if(d<cd)return false;if(i===0&&mins(m.t)>nowMin()&&!st(m,d))return false;return true}

function reports(){
  var ms=sched(),td=today(),taken=0,exp=0,per=[];
  ms.forEach(function(m){var t=0,e=0;for(var i=0;i<win;i++){var d=new Date(td);d.setDate(d.getDate()-i);if(!counts(m,i,d))continue;e++;if(st(m,d)==='taken')t++}per.push([m,t,e]);taken+=t;exp+=e});
  var streak=0;
  for(var i=0;i<365;i++){var d=new Date(td);d.setDate(d.getDate()-i);var ex=ms.filter(function(m){return counts(m,i,d)});
    if(!ex.length){if(i===0)continue;break}
    if(ex.every(function(m){return st(m,d)==='taken'}))streak++;else break}
  var pct=exp?Math.round(taken*100/exp):0,col=pct<50?'#b91c1c':pct<80?'#9a5b13':'#0d9488';
  function stat(l,v,c){return '<div class="card stat" style="margin:0"><div class="l">'+l+'</div><div class="v" style="'+(c?'color:'+c:'')+'">'+v+'</div></div>'}
  var seg=[7,30,90].map(function(w){return '<button class="'+(w===win?'on':'')+'" onclick="win='+w+';draw()">'+w+' days</button>'}).join('');
  return '<h2 class="pt">Reports ('+esc(S.name||'Profile')+')</h2><p class="mu" style="margin:-2px 0 14px">Adherence and health trends over time.</p><div class="row" style="margin-bottom:12px">'+seg+'</div>'
   +'<div class="grid">'+stat('Adherence',pct+'%',col)+stat('Doses taken',taken)+stat('Missed / skipped',exp-taken,'#b91c1c')+stat('Streak',streak+' days')+'</div>'
   +'<div class="card"><b>Adherence summary</b><div class="mu">Window: last '+win+' days</div>'
   +(per.length?per.map(function(x){var p=x[2]?x[1]/x[2]:0;return '<div style="margin-top:12px"><div class="item" style="border:0;padding:0"><b>'+esc(x[0].n)+'</b><span class="mu">'+Math.round(p*100)+'% · '+x[1]+'/'+x[2]+'</span></div><div class="bar"><i style="width:'+Math.round(p*100)+'%"></i></div></div>'}).join(''):'<p class="mu">Add medicines and times in Settings.</p>')+'</div>';
}

function quickSearch(n){iq=n;draw();lookup()}

function info(){
  miCss();miLoadIndex().then(function(){var e=$('miIdxNote');if(e)e.textContent=miIdxNote()});
  var savedChips=S.meds.length?'<label>'+esc(S.name||'Profile')+'\'s medicines (tap to view)</label><div class="chips">'+S.meds.map(function(m){return '<button onclick="look('+m.id+')">'+esc(m.n)+'</button>'}).join('')+'</div>':'';
  var common=['Dolo 650','Metformin','Pan 40','Azithromycin','Cetirizine','Vitamin B12'];
  var sampleChips='<label>Popular medicines (quick check)</label><div class="chips">'+common.map(function(n){return '<button onclick="quickSearch(\''+n+'\')">'+n+'</button>'}).join('')+'</div>';

  var scannerArea='';
  if(camOpen){
    scannerArea='<div class="scan-box"><video id="scanVid" class="scan-video" autoplay playsinline></video>'
      +'<div class="row"><button class="p" onclick="capturePhoto()">Capture & Scan</button><button onclick="closeScanner()">Cancel</button></div>'
      +(scanStatusMsg?'<div class="scan-status">'+esc(scanStatusMsg)+'</div>':'')
      +'</div>';
  }else if(scanPreviewUrl||scanStatusMsg){
    var wordChips=detectedWords.length?'<div style="margin-top:8px"><label style="font-size:12px">Detected words (tap to search):</label><div class="chips" style="margin-bottom:4px">'+detectedWords.map(function(w){return '<button onclick="quickSearch(\''+esc(w)+'\')">'+esc(w)+'</button>'}).join('')+'</div></div>':'';
    scannerArea='<div class="scan-box">'
      +(scanPreviewUrl?'<img src="'+scanPreviewUrl+'" class="scan-preview" alt="Scanned medicine">':'')
      +(scanStatusMsg?'<div class="scan-status">'+esc(scanStatusMsg)+'</div>':'')
      +wordChips
      +'<div style="text-align:right;margin-top:6px"><button style="padding:4px 10px;font-size:12px" onclick="clearScan()">Clear Image</button></div></div>';
  }

  return '<h2 class="pt">Medicine information</h2><p class="mu" style="margin:-2px 0 14px">Type a medicine name, scan its strip with camera, or upload an image.</p>'
   +'<div class="card">'
   +'<div class="row" style="margin-bottom:12px">'
   +'<button type="button" onclick="startCamera()">Scan Medicine</button>'
   +'<label class="btn" style="margin:0;cursor:pointer">Upload Image<input type="file" accept="image/*" hidden onchange="handleImageUpload(this)"></label>'
   +'</div>'
   +scannerArea
   +'<label for="q">Medicine name (any country: brand, generic or salt)</label>'
   +'<div class="mi-wrap"><input id="q" value="'+esc(iq)+'" placeholder="e.g., Dolo 650, Nurofen, Voltaren, Paracetamol, Metformin 500" autocomplete="off" oninput="iq=this.value;$(\'qerr\').hidden=true;miSuggest(this.value)" onkeydown="if(event.key===\'Enter\'){miHideSug();lookup()}"><div id="miSug" class="mi-sug" hidden></div></div><div id="qerr" class="err" hidden></div>'+savedChips+sampleChips
   +'<button id="go" class="p" style="width:100%" onclick="miHideSug();lookup()">Get Information</button><div id="miIdxNote" class="mu" style="font-size:12px;margin-top:6px">'+miIdxNote()+'</div><div class="mu" style="font-size:11px">Medicine search v3 (global)</div></div><div id="out">'+iout+'</div>';
}

function look(id){var m=S.meds.filter(function(x){return x.id===id})[0];if(!m)return;iq=m.n;iout='';tab='info';draw();lookup()}

/* =========================================================
   MEDICINE INFORMATION - verified-source search
   Sources: RxNorm (NLM) for names/strengths/spelling, openFDA drug labels
   (DailyMed SPL) for clinical text, MedlinePlus Connect (NLM) for patient info.
   Optional Indian brand index: indian-brands.json (same folder).
   Nothing is generated or guessed: missing data shows MI_NA.
   ========================================================= */
var MI={idx:null,idxP:null,seq:0,sugSeq:0,timer:null,sug:[],cands:[],ctx:null,rxVer:'',css:false};
var MI_RX='https://rxnav.nlm.nih.gov/REST';
var MI_NA='Verified information not available.';
var MI_INN={paracetamol:'acetaminophen',salbutamol:'albuterol',adrenaline:'epinephrine',noradrenaline:'norepinephrine',frusemide:'furosemide',rifampicin:'rifampin',lignocaine:'lidocaine',pethidine:'meperidine',glibenclamide:'glyburide',thyroxine:'levothyroxine',amoxycillin:'amoxicillin',cyclosporin:'cyclosporine','vitamin c':'ascorbic acid'};
var MI_COMBO={'augmentin':1,'combiflam':1,'pan d':1,'pan-d':1,'neurobion':1,'nurokind':1};

function miCss(){
  if(MI.css||!document.head)return;MI.css=true;
  var s=document.createElement('style');
  s.textContent='.mi-wrap{position:relative}.mi-sug{position:absolute;left:0;right:0;top:100%;z-index:30;background:#fff;border:1px solid #a7f3d0;border-radius:10px;box-shadow:0 8px 20px rgba(15,23,42,.14);max-height:260px;overflow:auto}'
  +'.mi-sug button{display:flex!important;justify-content:space-between;gap:8px;width:100%;text-align:left;border:0!important;border-radius:0!important;background:#fff!important;padding:10px 12px!important;margin:0!important;font-size:14px;color:#0f172a!important}'
  +'.mi-sug button:hover{background:#f0fdf4!important}.mi-sug small{color:#0d9488;font-size:11px;white-space:nowrap}'
  +'.mi-card h3{margin:0 0 8px;font-size:15px;color:#065f46}.mi-p{margin:0 0 8px;font-size:14px;line-height:1.55;color:#0f172a;word-break:break-word}.mi-sub{font-weight:700;font-size:13px;margin:8px 0 2px;color:#0f172a}'
  +'.mi-na{color:#64748b;font-style:italic;font-size:14px;margin:0}.mi-src{font-size:11.5px;color:#64748b;margin-top:8px;border-top:1px dashed #cbd5e1;padding-top:6px;line-height:1.45}'
  +'.card.mi-warn{background:#fef2f2!important;border-color:#fecaca!important}.card.mi-warn h3{color:#b91c1c}.card.mi-int{background:#fffbeb!important;border-color:#fde68a!important}.card.mi-int h3{color:#92400e}'
  +'.card.mi-disc{background:#fef8ec!important;border-color:#f3e2c7!important;color:#7c4a0d;font-size:13px;line-height:1.5}'
  +'.mi-kv{display:grid;grid-template-columns:130px 1fr;gap:4px 10px;font-size:14px}.mi-kv b{color:#475569;font-weight:600}'
  +'.mi-pick{display:block!important;width:100%;text-align:left;margin:0 0 8px!important;padding:10px 12px!important}.mi-pick small{display:block;color:#475569;font-weight:400;margin-top:2px}'
  +'.mi-spin{display:inline-block;width:16px;height:16px;border:2px solid #a7f3d0;border-top-color:#059669;border-radius:50%;animation:mispin .8s linear infinite;vertical-align:-3px;margin-right:8px}@keyframes mispin{to{transform:rotate(360deg)}}'
  +'.mi-sel{width:100%;margin-top:6px}details.mi-more summary{cursor:pointer;color:#0d9488;font-size:13px;font-weight:600}'
  +'.mi-link{display:inline-block;margin:0 6px 6px 0;padding:6px 10px;border:1px solid #a7f3d0;border-radius:8px;background:#fff;color:#065f46!important;font-size:13px;text-decoration:none}'
  +'@media(max-width:480px){.mi-kv{grid-template-columns:1fr}.mi-kv b{margin-top:6px}}';
  document.head.appendChild(s);
  document.addEventListener('click',function(e){if(!e.target.closest||!e.target.closest('.mi-wrap'))miHideSug()});
}
function miKey(s){return String(s||'').toLowerCase().replace(/[^a-z0-9]/g,'')}
function miLc(s){return String(s||'').toLowerCase().replace(/\s+/g,' ').trim()}
function miLev(a,b){var m=a.length,n=b.length;if(Math.abs(m-n)>2)return 9;var p=[],i,j;for(j=0;j<=n;j++)p[j]=j;for(i=1;i<=m;i++){var prev=p[0];p[0]=i;for(j=1;j<=n;j++){var t=p[j];p[j]=Math.min(p[j]+1,p[j-1]+1,prev+(a[i-1]===b[j-1]?0:1));prev=t}}return p[n]}

function miLoadIndex(){
  if(MI.idx)return Promise.resolve(MI.idx);
  if(MI.idxP)return MI.idxP;
  MI.idxP=fetch('indian-brands.json').then(function(r){if(!r.ok)throw new Error('missing');return r.json()}).then(function(j){
    var b=j.brands||j,m={},n=0;
    Object.keys(b).forEach(function(k){if(k==='meta')return;var v=Array.isArray(b[k])?b[k]:[b[k]];m[miKey(k)]={disp:k,recs:v};n++});
    MI.idx={map:m,meta:j.meta||{},n:n};return MI.idx;
  }).catch(function(){MI.idx={map:{},meta:{},n:0};return MI.idx});
  return MI.idxP;
}
function miIdxNote(){
  if(!MI.idx)return '';
  return MI.idx.n?('Indian brand index: '+MI.idx.n+' brands loaded'+(MI.idx.meta.source?' ('+MI.idx.meta.source+')':'')+'.')
    :'Indian brand index not loaded: Indian brand names are matched only via RxNorm and a short alias list. Generic and salt names work fully.';
}
function miIdxFind(q){
  var k=miKey(q),out={exact:null,near:[]};
  if(!k||!MI.idx||!MI.idx.n)return out;
  var map=MI.idx.map;
  if(map[k])out.exact=map[k];
  var tmp=[];
  for(var key in map){if(key===k)continue;
    if(k.length>=3&&key.indexOf(k)===0)tmp.push([0,map[key]]);
    else if(k.length>=4&&Math.abs(key.length-k.length)<=2){var d=miLev(key,k);if(d<=(k.length>6?2:1))tmp.push([d,map[key]])}}
  tmp.sort(function(a,b){return a[0]-b[0]});
  out.near=tmp.slice(0,6).map(function(x){return x[1]});
  return out;
}
async function miGet(url,ms){
  var timer,to=new Promise(function(_,rej){timer=setTimeout(function(){rej(new Error('timeout'))},ms||12000)});
  try{
    var r=await Promise.race([fetch(url),to]);
    if(r.status===404)return null;
    if(!r.ok)throw new Error('HTTP '+r.status);
    return await Promise.race([r.json(),to]);
  }finally{clearTimeout(timer)}
}
function miJsonp(url,ms){
  return new Promise(function(res,rej){
    var cb='miCb'+Date.now()+Math.floor(Math.random()*1000),sc=document.createElement('script'),to=setTimeout(function(){clean();rej(new Error('timeout'))},ms||8000);
    function clean(){clearTimeout(to);delete window[cb];if(sc.parentNode)sc.parentNode.removeChild(sc)}
    window[cb]=function(d){clean();res(d)};
    sc.onerror=function(){clean();rej(new Error('jsonp'))};
    sc.src=url+'&callback='+cb;document.head.appendChild(sc);
  });
}
function miSaltName(s){var t=String(s||'').replace(/\(.*?\)/g,' ').replace(/\d[\d.,]*\s*(mg|mcg|µg|g|ml|iu|%).*$/i,'').replace(/\s+/g,' ').trim().toLowerCase();return MI_INN[t]||t}
function miAliasTerm(lc){
  if(MI_COMBO[lc])return '';
  var k=MED_ALIASES[lc];if(!k||k==='vitaminb12')return '';
  if(k==='vitaminc')return 'ascorbic acid';
  return MI_INN[k]||k;
}
function miParse(q){
  var unit=/(\d+(?:\.\d+)?)\s*(mg|mcg|µg|g|ml|iu)\b/ig;
  var hint=(q.match(/(\d+(?:\.\d+)?)/)||[])[1]||'';
  var stripped=q.replace(unit,' ').replace(/\b(tablets?|tabs?|capsules?|caps?|syrup|suspension|injection|inj|drops|cream|gel|ointment)\b/ig,' ').replace(/\b\d+(?:\.\d+)?\b/g,' ').replace(/\s+/g,' ').trim();
  return {full:q.trim(),stripped:stripped||q.trim(),hint:hint};
}

/* ---------- label helpers ---------- */
function miClean(t){return String(t).replace(/\s+/g,' ').replace(/^\s*(\d+(\.\d+)*\s+)?[A-Z][A-Z &,\/()\-]{4,}(?=\s+[A-Z][a-z0-9])/,'').trim()}
function miField(it,keys){
  for(var i=0;i<keys.length;i++){var v=it[keys[i][0]];
    if(v&&v.length){var t=miClean(Array.isArray(v)?v.join(' '):String(v));if(t.length>3)return {text:t,name:keys[i][1]}}}
  return null;
}
function miTxt(t){
  if(t.length<=700)return '<p class="mi-p">'+esc(t)+'</p>';
  var cut=t.lastIndexOf('. ',600);if(cut<200)cut=600;
  return '<p class="mi-p">'+esc(t.slice(0,cut+1))+'</p><details class="mi-more"><summary>Show full label text</summary><p class="mi-p">'+esc(t.slice(cut+1))+'</p></details>';
}
function miDate(d){
  var m=/^(\d{4})(\d{2})(\d{2})$/.exec(String(d||''));if(!m)return 'date not provided';
  var mo=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+m[2]-1];
  return mo?(+m[3]+' '+mo+' '+m[1]):'date not provided';
}
function miLabelSrc(lb,names){
  var o=lb.openfda||{};
  return 'Source: FDA prescribing information via openFDA / DailyMed'+(names&&names.length?' (label section: '+esc(names.join('; '))+')':'')
    +' · Label last updated: '+esc(miDate(lb.effective_time))+(o.manufacturer_name&&o.manufacturer_name[0]?' · '+esc(o.manufacturer_name[0]):'');
}
var MI_KEYS=['indications_and_usage','dosage_and_administration','adverse_reactions','contraindications','drug_interactions','warnings','warnings_and_cautions','boxed_warning','pregnancy','nursing_mothers','pediatric_use','geriatric_use','do_not_use','ask_doctor','stop_use'];
function miScore(it){var n=0;MI_KEYS.forEach(function(k){if(it[k]&&it[k].length)n++});return n}
async function miFindLabel(term,rxcui){
  var t=encodeURIComponent(term),s=rxcui?('openfda.rxcui:"'+encodeURIComponent(rxcui)+'"')
    :('openfda.generic_name:"'+t+'"+OR+openfda.brand_name:"'+t+'"+OR+openfda.substance_name:"'+t+'"');
  var j=await miGet('https://api.fda.gov/drug/label.json?search='+s+'&limit=10',12000);
  var r=(j&&j.results)||[];if(!r.length)return null;
  r.sort(function(a,b){return (miScore(b)-miScore(a))||String(b.effective_time||'').localeCompare(String(a.effective_time||''))});
  return r[0];
}
function miVariants(j,hint){
  var out=[],seen={};
  ((j&&j.drugGroup&&j.drugGroup.conceptGroup)||[]).forEach(function(cg){
    if(cg.tty!=='SCD'&&cg.tty!=='SBD')return;
    (cg.conceptProperties||[]).forEach(function(p){if(seen[p.rxcui])return;seen[p.rxcui]=1;out.push({rxcui:p.rxcui,name:p.name,tty:cg.tty})})});
  out.sort(function(a,b){var ma=hint&&new RegExp('\\b'+hint+'\\b').test(a.name)?0:1,mb=hint&&new RegExp('\\b'+hint+'\\b').test(b.name)?0:1;return (ma-mb)||a.name.localeCompare(b.name)});
  return out.slice(0,150);
}
async function miMedline(rxcui){
  if(!rxcui)return null;
  var u='https://connect.medlineplus.gov/service?mainSearchCriteria.v.cs=2.16.840.1.113883.6.88&mainSearchCriteria.v.c='+encodeURIComponent(rxcui)+'&informationRecipient.languageCode.c=en&knowledgeResponseType=';
  var j;try{j=await miGet(u+'application/json',8000)}catch(e){j=await miJsonp(u+'application/javascript',8000)}
  var e=j&&j.feed&&j.feed.entry&&j.feed.entry[0];if(!e)return null;
  var title=e.title&&(e.title._value||e.title),link=e.link&&e.link[0]&&e.link[0].href,sum=(e.summary&&(e.summary._value||e.summary))||'';
  if(!link)return null;
  return {title:String(title||'MedlinePlus drug information'),link:link,sum:String(sum).replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim().slice(0,400)};
}
async function miRxVersion(){
  if(MI.rxVer)return MI.rxVer;
  var j=await miGet(MI_RX+'/version.json',6000);
  MI.rxVer=(j&&j.version)?String(j.version):'';return MI.rxVer;
}

/* ---------- GLOBAL layer ---------- */
var MI_CH='https://www.ebi.ac.uk/chembl/api/data';
var MI_CA='https://health-products.canada.ca/api/drug';
var MI_SYN={INN:'WHO (INN, international)',USAN:'USA (USAN)',BAN:'UK (BAN)',JAN:'Japan (JAN)',DCF:'France (DCF)',FDA:'USA (FDA name)'};
function miToday(){return new Date().toLocaleDateString('en-IN')}
async function miChemblFind(q){
  var e=encodeURIComponent(q);
  var j=await miGet(MI_CH+'/molecule.json?molecule_synonyms__molecule_synonym__iexact='+e+'&limit=10',12000);
  var m=(j&&j.molecules)||[];
  if(m.length)return {mols:m,fuzzy:false};
  j=await miGet(MI_CH+'/molecule/search.json?q='+e+'&limit=6',12000);
  return {mols:(j&&j.molecules)||[],fuzzy:true};
}
function miDistinctMols(ms){
  var seen={},out=[];
  ms.sort(function(a,b){return (b.max_phase||0)-(a.max_phase||0)});
  ms.forEach(function(m){var k=m.pref_name||m.molecule_chembl_id;if(!m.pref_name||seen[k])return;seen[k]=1;out.push(m)});
  return out;
}
function miMolTerms(mol){
  var by={USAN:[],INN:[],BAN:[]};
  (mol.molecule_synonyms||[]).forEach(function(s){if(by[s.syn_type])by[s.syn_type].push(String(s.molecule_synonym||''))});
  var all=by.USAN.concat([mol.pref_name||''],by.INN,by.BAN),seen={},out=[];
  all.forEach(function(t){t=t.toLowerCase().trim();if(t&&!seen[t]){seen[t]=1;out.push(t)}});
  out.sort(function(a,b){return (MI_INN[b]?0:1)-(MI_INN[a]?0:1)});
  var us=out.filter(function(t){return by.USAN.some(function(u){return u.toLowerCase().trim()===t})});
  return us.concat(out.filter(function(t){return us.indexOf(t)<0})).slice(0,4);
}
function miCtxGlobal(q,mol,hint){
  var terms=miMolTerms(mol),pref=String(mol.pref_name||'').toLowerCase();
  return {q:q,via:'global',terms:terms.length?terms:[pref],ingredients:[terms[0]||pref],ing:0,hint:hint,variants:[],sel:-1,label:null,failed:[],g:{mol:mol},
    gnote:'"'+q+'" is recognised as a name for '+(mol.pref_name||pref)+' (source: ChEMBL, EMBL-EBI). Clinical text below comes from the US FDA label for the active ingredient; the label for the product sold in your country can differ.'};
}
async function miCanadaIng(term){
  var j=await miGet(MI_CA+'/activeingredient/?ingredientname='+encodeURIComponent(term)+'&lang=en&type=json',15000);
  var t=term.toLowerCase(),rows=(Array.isArray(j)?j:[]).filter(function(r){return String(r.ingredient_name||'').toLowerCase().indexOf(t)>=0});
  var cnt={},st={};
  rows.forEach(function(r){cnt[r.drug_code]=1;if(r.strength)st[String(r.strength).trim()+' '+String(r.strength_unit||'').trim()]=1});
  var codes=Object.keys(cnt);
  var pr=await Promise.allSettled(codes.slice(0,10).map(function(c){return miGet(MI_CA+'/drugproduct/?id='+c+'&lang=en&type=json',10000)}));
  var prods=[];pr.forEach(function(x){if(x.status!=='fulfilled'||!x.value)return;var p=Array.isArray(x.value)?x.value[0]:x.value;if(p&&p.brand_name)prods.push({brand:p.brand_name,company:p.company_name||'',din:p.drug_identification_number||''})});
  return {total:codes.length,strengths:Object.keys(st).sort(function(a,b){return parseFloat(a)-parseFloat(b)}).slice(0,25),products:prods};
}
async function miCanadaBrand(q){
  var j=await miGet(MI_CA+'/drugproduct/?brandname='+encodeURIComponent(q)+'&lang=en&type=json',12000);
  var l=(Array.isArray(j)?j:[]).filter(function(p){return String(p.brand_name||'').toLowerCase()===q.toLowerCase()});
  if(!l.length)return null;
  var a=await miGet(MI_CA+'/activeingredient/?id='+l[0].drug_code+'&lang=en&type=json',10000);
  var ing=(Array.isArray(a)?a:[]).map(function(r){return String(r.ingredient_name||'').toLowerCase().trim()}).filter(Boolean);
  return ing.length?{ing:ing,brand:l[0].brand_name,company:l[0].company_name||''}:null;
}
async function miAtc(codes){
  var r=await Promise.allSettled(codes.map(function(c){return miGet(MI_CH+'/atc_class.json?who_atc_code='+encodeURIComponent(c),10000)}));
  var out=[];
  r.forEach(function(x,i){if(x.status!=='fulfilled'||!x.value)return;var a=(x.value.atc||x.value.atc_classifications||[])[0];if(!a)return;
    out.push({code:codes[i],path:[a.level1_description,a.level2_description,a.level3_description,a.level4_description].filter(Boolean)})});
  return out;
}
async function miGlobal(ctx){
  var my=MI.seq,term=ctx.ingredients[ctx.ing],pre=ctx.g&&ctx.g.mol,g={failed:[],mol:pre||null};
  ctx.gLoading=true;
  var r=await Promise.allSettled([pre?Promise.resolve(pre):miChemblFind(term).then(function(x){return x.fuzzy?null:miDistinctMols(x.mols)[0]||null}),miCanadaIng(term)]);
  if(r[0].status==='fulfilled')g.mol=r[0].value;else g.failed.push('ChEMBL');
  if(r[1].status==='fulfilled')g.ca=r[1].value;else{g.ca=null;g.caFail=true;g.failed.push('Health Canada DPD')}
  var codes=(g.mol&&g.mol.atc_classifications||[]).slice(0,3);
  var rr=await Promise.allSettled([codes.length?miAtc(codes):Promise.resolve([]),g.mol?miGet(MI_CH+'/status.json',6000):Promise.resolve(null)]);
  g.atc=rr[0].status==='fulfilled'?rr[0].value:[];
  g.ver=rr[1].status==='fulfilled'&&rr[1].value&&rr[1].value.chembl_db_version?rr[1].value.chembl_db_version:'';
  if(my!==MI.seq)return;
  ctx.g=g;ctx.gLoading=false;
  if(MI.ctx===ctx)miShow(ctx);
}
async function miRunGlobal(ctx){
  var base=ctx.ingredients.slice();
  for(var i=0;i<Math.min(ctx.terms.length,3);i++){
    ctx.ingredients=ctx.keepIng?base:[ctx.terms[i]];ctx.ing=0;
    if(await miLoadDrug(ctx,true))return true;
    if(ctx.keepIng)break;
  }
  ctx.ingredients=ctx.keepIng?base:[ctx.terms[0]];ctx.ing=0;ctx.label=null;ctx.variants=[];ctx.failed=[];
  await miGlobal(ctx);
  return !!(ctx.g&&(ctx.g.mol||(ctx.g.ca&&ctx.g.ca.total)));
}
async function miGlobalResolve(name,p){
  var mols=[],fuzzy=[],qs=p.full===p.stripped?[p.stripped]:[p.full,p.stripped];
  for(var i=0;i<qs.length&&!mols.length;i++){
    try{var r=await miChemblFind(qs[i]);var d=miDistinctMols(r.mols);if(r.fuzzy)fuzzy=d;else mols=d}catch(e){}
  }
  function mk(m){return {kind:'mol',label:m.pref_name,sub:(m.max_phase==4?'Approved drug':'Investigational / other')+(m.atc_classifications&&m.atc_classifications.length?' · ATC '+m.atc_classifications[0]:''),ctx:miCtxGlobal(name,m,p.hint)}}
  if(mols.length>1)return {picker:mols.slice(0,6).map(mk)};
  if(mols.length===1)return {ctx:miCtxGlobal(name,mols[0],p.hint)};
  try{
    var cb=await miCanadaBrand(p.stripped);
    if(cb){return {ctx:{q:name,via:'global',keepIng:true,terms:[cb.ing[0]],ingredients:cb.ing,ing:0,hint:p.hint,variants:[],sel:-1,label:null,failed:[],g:null,
      gnote:'"'+name+'" is a brand authorised in Canada'+(cb.company?' ('+cb.company+')':'')+' containing '+cb.ing.join(' + ')+' (source: Health Canada DPD). Clinical text below comes from the US FDA label for the active ingredient; your local product label can differ.'}}}
  }catch(e){}
  return fuzzy.length?{fuzzy:fuzzy.slice(0,5).map(mk)}:null;
}
function miLinks(term,atc){
  var t=encodeURIComponent(term),L=[
   ['USA · DailyMed (FDA)','https://dailymed.nlm.nih.gov/dailymed/search.cfm?labeltype=all&query='+t],
   ['UK · NHS medicines','https://www.nhs.uk/search/results?q='+t],
   ['UK · MHRA products','https://products.mhra.gov.uk/search/?search='+t],
   ['EU · EMA','https://www.ema.europa.eu/en/search?search_api_fulltext='+t],
   ['India · CDSCO','https://cdsco.gov.in/'],
   ['WHO · ATC/DDD index',atc?'https://atcddd.fhi.no/atc_ddd_index/?code='+encodeURIComponent(atc)+'&showdescription=no':'https://atcddd.fhi.no/atc_ddd_index/'],
   ['WHO · Essential Medicines','https://list.essentialmeds.org/'],
   ['Canada · Health Canada DPD','https://health-products.canada.ca/dpd-bdpp/'],
   ['Japan · PMDA','https://www.pmda.go.jp/PmdaSearch/iyakuSearch/'],
   ['Germany · PharmNet.Bund','https://www.pharmnet-bund.de/'],
   ['Australia · TGA (ARTG)','https://www.tga.gov.au/resources/artg']];
  return L.map(function(x){return '<a class="mi-link" href="'+esc(x[1])+'" target="_blank" rel="noopener">'+esc(x[0])+'</a>'}).join('');
}
function miMarketCard(ctx){
  var o=ctx.label?(ctx.label.openfda||{}):null,gAny=ctx.g,g=(gAny&&gAny.failed)?gAny:null,rows=[],term=ctx.ingredients[ctx.ing],atc=g&&g.atc&&g.atc[0]?g.atc[0].code:(gAny&&gAny.mol&&gAny.mol.atc_classifications&&gAny.mol.atc_classifications[0])||'';
  rows.push(['United States (FDA)',ctx.label?'Verified: FDA label found'+(o.manufacturer_name&&o.manufacturer_name[0]?' ('+esc(o.manufacturer_name[0])+')':'')+', updated '+esc(miDate(ctx.label.effective_time)):(ctx.failed&&ctx.failed.indexOf('openFDA')>=0?'Could not be checked':'No FDA label found for this name')]);
  rows.push(['Canada (Health Canada)',!g?'Checking...':g.caFail?'Could not be checked':(g.ca&&g.ca.total?'Verified: '+g.ca.total+' authorised product(s) contain this ingredient (some may be combinations)':'No product found')]);
  rows.push(['UK · EU · India · Japan · Germany · Australia','Not searched automatically. Open the official database below.']);
  return miSection('','Where this medicine is registered','<div class="mi-kv">'+rows.map(function(x){return '<b>'+x[0]+'</b><span>'+x[1]+'</span>'}).join('')+'</div><div class="mi-sub">Official databases (open to verify product, strength and approval status)</div><div>'+miLinks(term,atc)+'</div>',
    'Country status is shown only where an official database could be queried. Registration in other countries is not assumed. Searched ingredient: '+esc(term)+'.');
}
function miGlobalCards(ctx){
  var g=(ctx.g&&ctx.g.failed)?ctx.g:null,h='';
  if(!g)return (ctx.gLoading||ctx.g)?'<div class="card mi-card"><span class="mi-spin"></span>Checking international databases (ChEMBL, WHO ATC, Health Canada)...</div>':'';
  if(g.failed.length)h+='<div class="card mi-card mi-int" style="font-size:13px">Could not reach: '+esc(g.failed.join(', '))+'. International details may be incomplete.</div>';
  var src=function(s){return s+' · retrieved '+esc(miToday())};
  if(g.mol){
    var by={},brands=[],seenB={};
    (g.mol.molecule_synonyms||[]).forEach(function(s){var n=String(s.molecule_synonym||'').trim();if(!n)return;var k=n.toLowerCase();
      if(s.syn_type==='TRADE_NAME'){if(!seenB[k]){seenB[k]=1;brands.push(n)}}
      else if(MI_SYN[s.syn_type]){var a=by[s.syn_type]=by[s.syn_type]||[];if(a.map(function(x){return x.toLowerCase()}).indexOf(k)<0)a.push(n)}});
    var rows=[];Object.keys(MI_SYN).forEach(function(t){if(by[t])rows.push([MI_SYN[t],esc(by[t].slice(0,6).join(', '))])});
    if(brands.length)rows.push(['Brand names (country not stated by the source)',esc(brands.slice(0,25).join(', '))+(brands.length>25?' and '+(brands.length-25)+' more':'')]);
    if(g.mol.first_approval)rows.push(['First approval (year)',esc(g.mol.first_approval)]);
    h+=miSection('','Names in different countries',rows.length?'<div class="mi-kv">'+rows.map(function(x){return '<b>'+x[0]+'</b><span>'+x[1]+'</span>'}).join('')+'</div>':miNA(),
      src('Source: ChEMBL, EMBL-EBI'+(g.ver?' ('+esc(g.ver)+')':'')+'. Name types are the official naming systems of each country; they show which names exist, not where a product is sold'));
  }
  if(g.atc&&g.atc.length)h+=miSection('','WHO ATC classification',g.atc.map(function(a){return '<p class="mi-p"><b>'+esc(a.code)+'</b>: '+esc(a.path.join(' › '))+' <a href="https://atcddd.fhi.no/atc_ddd_index/?code='+encodeURIComponent(a.code)+'&showdescription=no" target="_blank" rel="noopener">WHO index</a></p>'}).join(''),src('Source: WHO Anatomical Therapeutic Chemical classification, via ChEMBL'));
  if(g.ca&&g.ca.total){
    var b='<p class="mi-p"><b>Strengths authorised in Canada:</b> '+(g.ca.strengths.length?esc(g.ca.strengths.join(' · ')):'not listed')+'</p>';
    if(g.ca.products.length)b+='<div style="overflow-x:auto"><table style="width:100%;font-size:13px;border-collapse:collapse"><tr style="text-align:left"><th>Brand</th><th>Company</th><th>DIN</th></tr>'+g.ca.products.map(function(p){return '<tr><td>'+esc(p.brand)+'</td><td>'+esc(p.company)+'</td><td>'+esc(p.din)+'</td></tr>'}).join('')+'</table></div><p class="mi-p" style="font-size:12px;margin-top:4px">Showing '+g.ca.products.length+' of '+g.ca.total+'. Includes combination products. Check marketing status in the DPD.</p>';
    h+=miSection('','Canada: authorised products & strengths',b,src('Source: Health Canada Drug Product Database (updated nightly by Health Canada)'));
  }
  return h;
}

/* ---------- load + render one resolved medicine ---------- */
async function miLoadDrug(ctx,keepG){
  var term=ctx.ingredients[ctx.ing],my=MI.seq;
  if(!keepG)ctx.g=null;ctx.gLoading=false;
  var r=await Promise.allSettled([miGet(MI_RX+'/drugs.json?name='+encodeURIComponent(term),12000),miFindLabel(term,null)]);
  if(my!==MI.seq)return false;
  ctx.failed=[];
  if(r[0].status==='fulfilled')ctx.variants=miVariants(r[0].value,ctx.hint);else{ctx.variants=[];ctx.failed.push('RxNorm')}
  if(r[1].status==='fulfilled')ctx.label=r[1].value;else{ctx.label=null;ctx.failed.push('openFDA')}
  ctx.sel=-1;ctx.note='';ctx.ml=null;
  if(!ctx.label&&!ctx.variants.length){if(ctx.failed.length===2)throw new Error('network: '+((r[0].reason&&r[0].reason.message)||'')+' / '+((r[1].reason&&r[1].reason.message)||''));return false}
  var rx=(ctx.label&&ctx.label.openfda&&ctx.label.openfda.rxcui&&ctx.label.openfda.rxcui[0])||(ctx.variants[0]&&ctx.variants[0].rxcui);
  var m=await Promise.allSettled([miMedline(rx),miRxVersion()]);
  if(my!==MI.seq)return false;
  if(m[0].status==='fulfilled')ctx.ml=m[0].value;else ctx.failed.push('MedlinePlus');
  ctx.gLoading=true;miGlobal(ctx).catch(function(e){log.warn('global',e);ctx.gLoading=false});
  return true;
}
async function miPickVariant(v){
  var ctx=MI.ctx;if(!ctx)return;v=+v;ctx.sel=v;ctx.note='';
  if(v<0){ctx.label=ctx.baseLabel||ctx.label;miShow(ctx);return}
  if(!ctx.baseLabel)ctx.baseLabel=ctx.label;
  var out=$('out');if(out)out.insertAdjacentHTML('afterbegin','<div class="card mi-card" id="miBusy"><span class="mi-spin"></span>Loading label for this strength / form...</div>');
  try{
    var lb=await miFindLabel(ctx.variants[v].name,ctx.variants[v].rxcui);
    if(lb)ctx.label=lb;else{ctx.label=ctx.baseLabel;ctx.note='No separate FDA label was found for "'+ctx.variants[v].name+'". The ingredient-level label is shown below; strength-specific details may differ.'}
  }catch(e){ctx.label=ctx.baseLabel;ctx.note='Could not load the label for this strength / form (network problem). The ingredient-level label is shown.'}
  miShow(ctx);
}
async function miPickIngredient(i){
  var ctx=MI.ctx;if(!ctx)return;ctx.ing=+i;MI.seq++;
  miSetOut('<div class="card mi-card"><span class="mi-spin"></span>Loading '+esc(ctx.ingredients[ctx.ing])+'...</div>');
  try{ctx.baseLabel=null;var ok=await miLoadDrug(ctx);if(ok)miShow(ctx);else miSetOut(miNotFound(ctx.ingredients[ctx.ing],[]))}
  catch(e){miSetOut(miErr(e))}
}
function miSetOut(html){iout=html;if(tab==='info'){var o=$('out');if(o)o.innerHTML=html;var g=$('go');if(g)g.disabled=false}}

function miSection(cls,title,body,src){return '<div class="card mi-card '+cls+'"><h3>'+title+'</h3>'+body+(src?'<div class="mi-src">'+src+'</div>':'')+'</div>'}
function miNA(){return '<p class="mi-na">'+MI_NA+'</p>'}
function miShow(ctx){
  MI.ctx=ctx;
  var lb=ctx.label,o=lb?(lb.openfda||{}):{},h='';
  var sel=ctx.sel>=0?ctx.variants[ctx.sel]:null;
  h+='<div class="card mi-card mi-disc"><b>Medical disclaimer.</b> This is general information from published drug labels, not medical advice. <b>Dosage must follow your doctor\'s prescription.</b> Never stop or change a prescribed medicine without medical advice. In an emergency call 112 (India) or your local emergency number.</div>';
  if(ctx.gnote)h+='<div class="card mi-card mi-int" style="font-size:13px">'+esc(ctx.gnote)+'</div>';
  if(ctx.note)h+='<div class="card mi-card mi-int">'+esc(ctx.note)+'</div>';
  if(ctx.failed&&ctx.failed.length)h+='<div class="card mi-card mi-int" style="font-size:13px">Could not reach: '+esc(ctx.failed.join(', '))+'. Some details may be missing; try again later.</div>';

  var kv=[];
  kv.push(['Searched as',esc(ctx.q)]);
  if(ctx.idxRec){var rc=ctx.idxRec;kv.push(['Indian brand',esc(ctx.idxName||ctx.q)]);
    if(rc.salts&&rc.salts.length)kv.push(['Salt composition',esc(rc.salts.join(' + '))]);
    if(rc.form)kv.push(['Form',esc(rc.form)]);if(rc.mfr)kv.push(['Manufacturer (India)',esc(rc.mfr)])}
  if(sel)kv.push(['Selected product',esc(sel.name)]);
  if(o.brand_name&&o.brand_name.length)kv.push(['US brand name(s)',esc(o.brand_name.slice(0,4).join(', '))]);
  if(o.generic_name&&o.generic_name.length)kv.push(['Generic name',esc(o.generic_name.slice(0,2).join(', '))]);
  var ai=lb&&lb.active_ingredient&&lb.active_ingredient.length?miClean(lb.active_ingredient.join('; ')):'';
  if(ai)kv.push(['Active ingredients',esc(ai.slice(0,300))]);
  else if(o.substance_name&&o.substance_name.length)kv.push(['Active ingredients',esc(o.substance_name.slice(0,4).join(', '))]);
  if(o.route&&o.route.length)kv.push(['Route',esc(o.route.join(', '))]);
  if(o.pharm_class_epc&&o.pharm_class_epc.length)kv.push(['Drug class',esc(o.pharm_class_epc[0])]);
  var nsrc=[];
  if(ctx.idxRec)nsrc.push('Brand composition: '+esc((MI.idx&&MI.idx.meta.source)||'Indian brand index')+' · last updated: '+esc((MI.idx&&MI.idx.meta.updated)||'not recorded in file')+' (not an official CDSCO record; check your strip)');
  if(ctx.via==='alias')nsrc.push('"'+esc(ctx.q)+'" was mapped to the generic name "'+esc(ctx.ingredients[0])+'" using the app\'s built-in alias list (not CDSCO-verified). Confirm the composition printed on your pack.');
  if(lb)nsrc.push(miLabelSrc(lb,['Package label / ingredients']));
  if(ctx.variants.length)nsrc.push('Names and strengths: RxNorm (U.S. National Library of Medicine)'+(MI.rxVer?', release '+esc(MI.rxVer):'')+', retrieved '+new Date().toLocaleDateString('en-IN'));
  h+=miSection('','Medicine name & composition','<div class="mi-kv">'+kv.map(function(x){return '<b>'+x[0]+'</b><span>'+x[1]+'</span>'}).join('')+'</div>',nsrc.join('<br>'));

  h+=miMarketCard(ctx);
  if(ctx.ingredients.length>1)h+='<div class="card mi-card"><h3>This brand has '+ctx.ingredients.length+' ingredients</h3><p class="mi-p">Label information is shown for one ingredient at a time. No combined-product label is shown unless verified.</p>'
    +ctx.ingredients.map(function(n,i){return '<button class="'+(i===ctx.ing?'p':'')+'" style="margin:0 6px 6px 0" onclick="miPickIngredient('+i+')">'+esc(n)+'</button>'}).join('')+'</div>';

  if(ctx.variants.length){
    h+='<div class="card mi-card"><h3>Strength & form ('+ctx.variants.length+' found)</h3><p class="mi-p">Each strength and form is listed separately. Pick yours to load its own label if one exists.</p>'
     +'<select class="mi-sel" aria-label="Strength and form" onchange="miPickVariant(this.value)"><option value="-1"'+(ctx.sel<0?' selected':'')+'>Ingredient-level label (all strengths)</option>'
     +ctx.variants.map(function(v,i){return '<option value="'+i+'"'+(ctx.sel===i?' selected':'')+'>'+esc(v.name)+'</option>'}).join('')+'</select></div>';
  }

  if(!lb){
    h+='<div class="card mi-card"><h3>Clinical information</h3><p class="mi-na">'+MI_NA+'</p><p class="mi-p" style="margin-top:6px">No FDA prescribing label was found for this name. Ask your doctor or pharmacist, or check the package insert.</p></div>';
  }else{
    var f,body,names;
    f=miField(lb,[['indications_and_usage','Indications and Usage'],['purpose','Purpose']]);
    h+=miSection('','Uses',f?miTxt(f.text):miNA(),f?miLabelSrc(lb,[f.name]):'');
    body='';names=[];
    [[[['dosage_and_administration','Dosage and Administration']],'General dosing, frequency and duration'],[[['pediatric_use','Pediatric Use']],'Children'],[[['geriatric_use','Geriatric Use']],'Older adults'],[[['dosage_forms_and_strengths','Dosage Forms and Strengths']],'Forms and strengths']].forEach(function(p){
      var x=miField(lb,p[0]);if(x){body+='<div class="mi-sub">'+p[1]+'</div>'+miTxt(x.text);names.push(x.name)}});
    body+='<p class="mi-p" style="font-weight:600;color:#9a5b13">Follow the dose prescribed by your doctor. Do not change it on your own.</p>';
    h+=miSection('','Dosage',names.length?body:miNA()+body,names.length?miLabelSrc(lb,names):'');
    f=miField(lb,[['adverse_reactions','Adverse Reactions'],['stop_use','Stop use and ask a doctor']]);
    h+=miSection('','Common side effects',f?miTxt(f.text):miNA(),f?miLabelSrc(lb,[f.name]):'');
    f=miField(lb,[['contraindications','Contraindications'],['do_not_use','Do not use'],['ask_doctor','Ask a doctor before use']]);
    var f2=f&&f.name!=='Ask a doctor before use'?miField(lb,[['ask_doctor','Ask a doctor before use']]):null;
    h+=miSection('','Who should avoid it',f?miTxt(f.text)+(f2?'<div class="mi-sub">Ask a doctor before use if</div>'+miTxt(f2.text):''):miNA(),f?miLabelSrc(lb,f2?[f.name,f2.name]:[f.name]):'');
    f=miField(lb,[['drug_interactions','Drug Interactions'],['ask_doctor_or_pharmacist','Ask a doctor or pharmacist']]);
    h+=miSection('mi-int','Drug interactions (important)',f?miTxt(f.text):miNA(),f?miLabelSrc(lb,[f.name]):'');
    var w1=miField(lb,[['boxed_warning','Boxed Warning']]),w2=miField(lb,[['warnings_and_cautions','Warnings and Precautions'],['warnings','Warnings'],['precautions','Precautions'],['general_precautions','General Precautions']]);
    var w3=miField(lb,[['when_using','When using this product']]);
    names=[];body='';
    if(w1){body+='<div class="mi-sub" style="color:#b91c1c">Boxed warning (most serious)</div>'+miTxt(w1.text);names.push(w1.name)}
    if(w2){body+=miTxt(w2.text);names.push(w2.name)}
    if(w3){body+='<div class="mi-sub">When using this product</div>'+miTxt(w3.text);names.push(w3.name)}
    h+=miSection('mi-warn','Warnings & precautions',names.length?body:miNA(),names.length?miLabelSrc(lb,names):'');
    f=miField(lb,[['information_for_patients','Information for Patients'],['patient_medication_information','Patient Medication Information'],['spl_patient_package_insert','Patient Package Insert'],['spl_medguide','Medication Guide'],['instructions_for_use','Instructions for Use']]);
    var hasDose=lb.dosage_and_administration&&lb.dosage_and_administration.length;
    h+=miSection('','How to take',f?miTxt(f.text):miNA()+(hasDose?'<p class="mi-p" style="margin-top:6px">See the Dosage card above for the label\'s administration instructions.</p>':''),f?miLabelSrc(lb,[f.name]):'');
    f=miField(lb,[['pregnancy','Pregnancy'],['pregnancy_or_breast_feeding','Pregnancy or Breast-feeding']]);
    var nf=miField(lb,[['nursing_mothers','Nursing Mothers'],['lactation','Lactation']]);
    names=[];body='';
    if(f){body+='<div class="mi-sub">Pregnancy</div>'+miTxt(f.text);names.push(f.name)}
    if(nf){body+='<div class="mi-sub">Breastfeeding</div>'+miTxt(nf.text);names.push(nf.name)}
    h+=miSection('','Pregnancy & breastfeeding',names.length?body:miNA(),names.length?miLabelSrc(lb,names):'');
  }
  h+=miGlobalCards(ctx);
  if(ctx.ml)h+=miSection('','Patient-friendly information (MedlinePlus)','<p class="mi-p"><a href="'+esc(ctx.ml.link)+'" target="_blank" rel="noopener"><b>'+esc(ctx.ml.title)+'</b></a></p>'+(ctx.ml.sum?'<p class="mi-p">'+esc(ctx.ml.sum)+'</p>':''),'Source: MedlinePlus.gov, U.S. National Library of Medicine · retrieved '+esc(new Date().toLocaleDateString('en-IN')));
  h+='<div class="card mi-card" style="font-size:12.5px;color:#475569;line-height:1.5">Label text comes from U.S. FDA-approved prescribing information. Products sold in India can differ in brand, strength, approved uses and warnings. Check the Indian package insert, ask your doctor or pharmacist, and see the Indian regulator at <a href="https://cdsco.gov.in/" target="_blank" rel="noopener">cdsco.gov.in</a>.</div>';
  miSetOut(h);
}

function miNotFound(q,sugs){
  return '<div class="card mi-card"><h3>"'+esc(q)+'"</h3><p class="mi-na">'+MI_NA+'</p><p class="mi-p" style="margin-top:6px">We could not verify this medicine in RxNorm, FDA labels or the Indian brand index. Check the spelling, or search by its generic / salt name (for example "Paracetamol" instead of a brand). Do not rely on guesses for any medicine.</p>'
   +(sugs&&sugs.length?'<div class="mi-sub">Did you mean:</div>'+sugs.map(function(s,i){return '<button class="mi-pick" onclick="miChoose('+i+')">'+esc(s.label)+'</button>'}).join(''):'')+'</div>';
}
function miErr(e){
  var off=!navigator.onLine||(e&&e.message==='network');
  return '<div class="card mi-card mi-warn"><h3>'+(navigator.onLine?'Could not reach the medicine databases':'You are offline')+'</h3><p class="mi-p">'
   +(navigator.onLine?'RxNorm / openFDA did not respond. This is usually temporary (network or rate limit).':'Medicine search needs an internet connection.')+' No medicine information was guessed.</p><p class="mi-p" style="font-size:12px;color:#64748b">Technical detail: '+esc((e&&e.message)||'unknown')+(/Failed to fetch|NetworkError|postMessage|timeout/i.test((e&&e.message)||'')?'<br><b>Likely cause:</b> this page is running inside a preview or sandbox that blocks outside websites, or an ad-blocker / firewall / school network is blocking them. Download the file and open it in Chrome (or use your https link), then try again.':'')+(location.protocol==='file:'?' | This page is opened as a file (file://). Open it through http://localhost or an https link.':'')+'</p><button class="p" onclick="lookup()">Try again</button></div>';
}
function miPicker(q,cands,title){
  MI.cands=cands;
  return '<div class="card mi-card"><h3>'+esc(title)+'</h3><p class="mi-p">Several medicines match "'+esc(q)+'". Please select the correct one. Similar names can be different medicines.</p>'
   +cands.map(function(c,i){return '<button class="mi-pick" onclick="miChoose('+i+')">'+esc(c.label)+(c.sub?'<small>'+esc(c.sub)+'</small>':'')+'</button>'}).join('')+'</div>';
}
function miCtxFromRec(q,disp,rec,hint){
  var ing=(rec.salts||[]).map(miSaltName).filter(Boolean);
  if(!ing.length)ing=[miSaltName(disp)];
  return {q:q,via:'idx',idxName:rec.name||disp,idxRec:rec,ingredients:ing,ing:0,hint:hint,variants:[],sel:-1,label:null,failed:[]};
}
async function miChoose(i){
  var c=MI.cands[i];if(!c)return;MI.seq++;
  if(c.kind==='spell'){iq=c.value;var q=$('q');if(q)q.value=iq;lookup();return}
  if(c.kind==='mol'){miSetOut('<div class="card mi-card"><span class="mi-spin"></span>Loading...</div>');try{var okm=await miRunGlobal(c.ctx);if(okm)miShow(c.ctx);else miSetOut(miNotFound(c.ctx.q,[]))}catch(e){miSetOut(miErr(e))}return}
  miSetOut('<div class="card mi-card"><span class="mi-spin"></span>Loading...</div>');
  try{var ctx=c.ctx;var ok=await miLoadDrug(ctx);if(ok)miShow(ctx);else miSetOut(miNotFound(ctx.q,[]))}catch(e){miSetOut(miErr(e))}
}

async function lookup(){
  var name=(iq||'').trim(),err=$('qerr');
  if(!name){if(err){err.textContent='Please enter a medicine name first';err.hidden=false}return}
  miCss();miHideSug();
  var my=++MI.seq,g=$('go');if(g)g.disabled=true;
  miSetOut('<div class="card mi-card"><span class="mi-spin"></span>Searching RxNorm, FDA labels and MedlinePlus...</div>');
  if(g)g.disabled=true;
  try{
    await miLoadIndex();
    var p=miParse(name),lcF=miLc(p.full),lcS=miLc(p.stripped);
    var hit=miIdxFind(p.full);if(!hit.exact)hit=miIdxFind(p.stripped);
    if(hit.exact){
      var recs=hit.exact.recs;
      if(recs.length>1){
        var cs=recs.map(function(r){return {kind:'idx',label:(r.name||hit.exact.disp)+(r.strength?' '+r.strength:''),sub:[(r.salts||[]).join(' + '),r.form,r.mfr].filter(Boolean).join(' · '),ctx:miCtxFromRec(name,hit.exact.disp,r,p.hint)}});
        miSetOut(miPicker(name,cs,'Select the correct product'));return;
      }
      var cx=miCtxFromRec(name,hit.exact.disp,recs[0],p.hint);
      if(await miLoadDrug(cx)){if(my===MI.seq)miShow(cx)}else miSetOut(miNotFound(name,[]));
      return;
    }
    var alias=miAliasTerm(lcF)||miAliasTerm(lcS);
    var term=alias||MI_INN[lcS]||p.stripped;
    var cx2={q:name,via:alias?'alias':'rx',ingredients:[term.toLowerCase()],ing:0,hint:p.hint,variants:[],sel:-1,label:null,failed:[]};
    if(await miLoadDrug(cx2)){if(my===MI.seq)miShow(cx2);return}
    if(my!==MI.seq)return;
    var gr=await miGlobalResolve(name,p);
    if(my!==MI.seq)return;
    if(gr&&gr.picker){MI.cands=gr.picker;miSetOut(miPicker(name,gr.picker,'Select the correct medicine'));return}
    if(gr&&gr.ctx){if(await miRunGlobal(gr.ctx)){if(my===MI.seq)miShow(gr.ctx);return}}
    if(my!==MI.seq)return;
    var cands=(gr&&gr.fuzzy)||[];
    hit.near.forEach(function(e){e.recs.slice(0,2).forEach(function(r){cands.push({kind:'idx',label:(r.name||e.disp)+(r.strength?' '+r.strength:''),sub:[(r.salts||[]).join(' + '),r.form,r.mfr].filter(Boolean).join(' · '),ctx:miCtxFromRec(name,e.disp,r,p.hint)})})});
    try{var sj=await miGet(MI_RX+'/spellingsuggestions.json?name='+encodeURIComponent(p.stripped),8000);
      var sl=(sj&&sj.suggestionGroup&&sj.suggestionGroup.suggestionList&&sj.suggestionGroup.suggestionList.suggestion)||[];
      sl.slice(0,6).forEach(function(s){cands.push({kind:'spell',label:s,value:s})})}catch(e){}
    if(my!==MI.seq)return;
    cands=cands.slice(0,8);MI.cands=cands;
    miSetOut(miNotFound(name,cands));
  }catch(e){
    log.warn('medicine lookup',e);
    if(my===MI.seq)miSetOut(miErr(e));
  }
}

/* ---------- autocomplete ---------- */
function miHideSug(){var s=$('miSug');if(s)s.hidden=true}
function miShowSug(){
  var s=$('miSug');if(!s)return;
  if(!MI.sug.length){s.hidden=true;return}
  s.innerHTML=MI.sug.map(function(x,i){return '<button type="button" onclick="miPick('+i+')"><span>'+esc(x.t)+'</span><small>'+esc(x.tag)+'</small></button>'}).join('');
  s.hidden=false;
}
function miPick(i){var x=MI.sug[i];if(!x)return;iq=x.t;var q=$('q');if(q)q.value=iq;miHideSug();lookup()}
function miSuggest(v){
  clearTimeout(MI.timer);
  var q=String(v||'').trim();
  if(q.length<2){MI.sug=[];miHideSug();return}
  miCss();
  MI.timer=setTimeout(async function(){
    var my=++MI.sugSeq,out=[],seen={};
    function add(t,tag){var k=t.toLowerCase();if(seen[k]||out.length>=8)return;seen[k]=1;out.push({t:t,tag:tag})}
    await miLoadIndex();
    var k=miKey(q),lc=q.toLowerCase();
    if(MI.idx.n){var n=0;for(var key in MI.idx.map){if(key.indexOf(k)===0){add(MI.idx.map[key].disp,'Indian brand');if(++n>=5)break}}}
    Object.keys(MED_ALIASES).forEach(function(a){if(a.indexOf(lc)===0&&!MI_COMBO[a])add(a.replace(/\b\w/g,function(c){return c.toUpperCase()}),'Brand')});
    if(my!==MI.sugSeq)return;
    MI.sug=out.slice();miShowSug();
    if(q.length>=3&&navigator.onLine){
      try{var j=await miGet(MI_RX+'/spellingsuggestions.json?name='+encodeURIComponent(q),6000);
        var l=(j&&j.suggestionGroup&&j.suggestionGroup.suggestionList&&j.suggestionGroup.suggestionList.suggestion)||[];
        l.slice(0,6).forEach(function(s){add(s,'Generic (RxNorm)')});
        if(my===MI.sugSeq){MI.sug=out.slice();miShowSug()}}catch(e){}
      if(q.length>=4){try{var cj=await miGet(MI_CH+'/molecule.json?molecule_synonyms__molecule_synonym__istartswith='+encodeURIComponent(q)+'&limit=5',7000);
        ((cj&&cj.molecules)||[]).forEach(function(m){(m.molecule_synonyms||[]).forEach(function(sy){var n=String(sy.molecule_synonym||'');if(n.toLowerCase().indexOf(lc)===0)add(n,'Global ('+(sy.syn_type==='TRADE_NAME'?'brand':sy.syn_type)+')')})});
        if(my===MI.sugSeq){MI.sug=out.slice();miShowSug()}}catch(e){}}
    }
  },250);
}

function emerg(){
  var s=S.sos,has=s.cg.p||s.son.p||s.dau.p;
  if(editSos||!has&&!s.notes&&!S.name){return '<div class="card"><h2>Emergency & Caregiver contacts for '+esc(S.name||'Profile')+'</h2>'
   +[['cg','Caregiver'],['son','Son'],['dau','Daughter']].map(function(x){var k=x[0];return '<div class="row"><div><label>'+x[1]+'\'s name</label><input id="n_'+k+'" value="'+esc(s[k].n)+'"></div><div><label>Mobile Number (WhatsApp/SMS)</label><input id="p_'+k+'" type="tel" value="'+esc(s[k].p)+'"></div></div>'}).join('')
   +'<label for="e_cg">Caregiver Gmail / Email (for reminder alerts)</label><input id="e_cg" type="email" placeholder="caregiver@gmail.com" value="'+esc(s.cg.e||'')+'">'
   +'<div id="eerr" class="err" hidden></div>'
   +'<label>Important medical notes (optional)</label><textarea id="nt" rows="3" placeholder="Allergies, blood group, medical conditions...">'+esc(s.notes)+'</textarea><p class="mu">Caregiver details sync automatically with Reminder Alerts in Settings.</p><button class="p" style="width:100%" onclick="saveSos()">Save</button></div>'}
  function call(l,c){return c.p?'<div class="card item"><div><b>'+esc(c.n)+' ('+l+')</b><div class="mu">'+esc(c.p)+(c.e?' • '+esc(c.e):'')+'</div></div><div class="links"><a class="btn wa-chip" href="'+getWhatsAppLink(c.p,S,sched()[0]||{n:'Medicine',t:'',dose:''})+'" target="_blank">WhatsApp</a><a class="btn p" href="'+tel(c.p)+'">Call</a></div></div>':''}
  var ml=S.meds.map(function(m){return '<div>• '+esc(m.n)+(m.dose?' - '+esc(m.dose):'')+(m.t?' ('+fmt12(m.t)+')':'')+'</div>'}).join('')||'<div>No medicines added</div>';
  return '<div class="sos"><div style="font-size:22px;font-weight:700">'+esc(S.name||'Enter name in Settings')+'</div><div style="margin:10px 0 4px;font-weight:600">Current medications:</div>'+ml+(s.notes?'<div style="margin:10px 0 4px;font-weight:600">Important notes:</div><div>'+esc(s.notes)+'</div>':'')+'</div>'
   +call('Caregiver',s.cg)+call('Son',s.son)+call('Daughter',s.dau)
   +'<button onclick="editSos=true;draw()" style="width:100%">Edit Contacts</button>';
}

function saveSos(){
  var cgEmail=$('e_cg')?$('e_cg').value.trim():'';
  if(cgEmail && !isValidEmail(cgEmail)){
    var err=$('eerr');
    if(err){err.textContent='Please enter a valid Caregiver email address (e.g., caregiver@gmail.com).';err.hidden=false;}
    return;
  }
  ['cg','son','dau'].forEach(function(k){
    var prevE=(S.sos[k]&&S.sos[k].e)||'';
    S.sos[k]={n:$('n_'+k).value.trim()||S.sos[k].n,p:$('p_'+k).value.trim(),e:prevE};
  });
  S.sos.cg.e=cgEmail;
  S.sos.notes=$('nt').value.trim();
  persist();editSos=false;draw();
}

/* =========================================================
   ORGANIZED TABBED SETTINGS (12-HR TIME + STRICT VALIDATION)
   ========================================================= */
var newMedTime24='09:00';
function updateNewMedTime12(){
  newMedTime24=read12HourPicker('nmt');
}

/* =========================================================
   RELIABLE ALARMS (Web Push). Only reminder TIMES go to your alarm server,
   never medicine names or personal data.
   ========================================================= */
var pushBusy=false,pushMsg='',pushTimer=null;
function pushB64ToBytes(b){var p='='.repeat((4-b.length%4)%4),t=(b+p).replace(/-/g,'+').replace(/_/g,'/'),r=atob(t),u=new Uint8Array(r.length);for(var i=0;i<r.length;i++)u[i]=r.charCodeAt(i);return u}
function pushSupported(){return 'serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window&&location.protocol.indexOf('http')===0}
function pushSchedule(){
  var u=APP.users[APP.currentUser],set={};
  if(u)(u.profiles||[]).forEach(function(p){(p.meds||[]).forEach(function(m){if(m.t)set[m.t]=1})});
  return Object.keys(set).sort();
}
async function pushPost(path,body){
  var r=await fetch(String(APP.push.url||'').replace(/\/+$/,'')+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!r.ok)throw new Error('Alarm server answered '+r.status);
  return r.json().catch(function(){return {}});
}
async function pushSync(){
  if(!APP.push||!APP.push.on)return;
  var reg=await navigator.serviceWorker.ready,sub=await reg.pushManager.getSubscription();
  if(!sub)return;
  await pushPost('/subscribe',{subscription:sub.toJSON(),times:pushSchedule(),tz:Intl.DateTimeFormat().resolvedOptions().timeZone});
}
function pushSyncSoon(){
  if(!APP.push||!APP.push.on)return;
  clearTimeout(pushTimer);
  pushTimer=setTimeout(function(){pushSync().catch(function(e){log.warn('push sync',e)})},2000);
}
async function pushEnable(){
  var url=(($('purl')||{}).value||'').trim().replace(/\/+$/,''),key=(($('pkey')||{}).value||'').trim();
  if(!/^https:\/\//i.test(url)){pushMsg='Enter your alarm server address (it starts with https://).';draw();return}
  if(key.length<60){pushMsg='Enter the public key from gen-keys.js.';draw();return}
  pushBusy=true;pushMsg='';draw();
  try{
    if(!pushSupported())throw new Error('This browser or page does not support push. Use Chrome over https.');
    var perm=await Notification.requestPermission();
    if(perm!=='granted')throw new Error('Notification permission was not allowed.');
    var reg=await navigator.serviceWorker.ready,sub=await reg.pushManager.getSubscription();
    if(sub&&APP.push.key&&APP.push.key!==key){await sub.unsubscribe();sub=null}
    if(!sub)sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:pushB64ToBytes(key)});
    APP.push={url:url,key:key,on:true};
    await pushSync();
    saveApp(true);
    pushMsg='Reliable alarms are ON. Tap "Send test" to check.';
  }catch(e){
    APP.push={url:url,key:key,on:false};
    pushMsg='Could not turn on: '+(e&&e.message?e.message:e);
  }
  pushBusy=false;draw();
}
async function pushDisable(){
  pushBusy=true;draw();
  try{
    var reg=await navigator.serviceWorker.ready,sub=await reg.pushManager.getSubscription();
    if(sub){try{await pushPost('/unsubscribe',{endpoint:sub.endpoint})}catch(e){}await sub.unsubscribe()}
  }catch(e){log.warn('push off',e)}
  APP.push.on=false;saveApp(true);
  pushMsg='Reliable alarms are OFF.';pushBusy=false;draw();
}
async function pushTest(){
  pushBusy=true;pushMsg='';draw();
  try{
    var reg=await navigator.serviceWorker.ready,sub=await reg.pushManager.getSubscription();
    if(!sub)throw new Error('Not subscribed on this device.');
    await pushSync();
    var r=await pushPost('/test',{endpoint:sub.endpoint});
    pushMsg=r.ok?'Test sent. If this page is open the banner is hidden; close or minimise the app to see it.':'The push service answered '+r.pushStatus+'.';
  }catch(e){pushMsg='Test failed: '+(e&&e.message?e.message:e)}
  pushBusy=false;draw();
}
function pushCard(){
  var on=APP.push&&APP.push.on,h='<div style="margin-top:14px;padding-top:12px;border-top:1px solid #a7f3d0"><b>Reliable Alarms (works when the app is closed)</b>'
   +'<p class="mu" style="margin:4px 0 8px">Uses your own free alarm server. It stores only your reminder times and a push address, never medicine names. When the alert arrives, open MEDiMiND to see which dose is due.</p>';
  if(!pushSupported())h+='<div class="mu" style="color:#b91c1c">Not available here. Use Chrome over https. On iPhone, add the app to the Home Screen first.</div>';
  else if(on)h+='<div class="switch-row"><div><b>Status</b><div class="mu">Times sent: '+(pushSchedule().join(', ')||'none yet (add a medicine)')+'</div></div><span class="badge b-ok">ON</span></div>'
   +'<div class="row"><button class="p" '+(pushBusy?'disabled ':'')+'onclick="pushTest()">Send test</button><button '+(pushBusy?'disabled ':'')+'onclick="pushDisable()">Turn off</button></div>';
  else h+='<label for="purl">Alarm server address</label><input id="purl" placeholder="https://medimind-alarms.yourname.workers.dev" value="'+esc((APP.push&&APP.push.url)||'')+'">'
   +'<label for="pkey">Public key</label><input id="pkey" placeholder="from gen-keys.js (VAPID_PUBLIC)" value="'+esc((APP.push&&APP.push.key)||'')+'">'
   +'<button class="p" style="width:100%" '+(pushBusy?'disabled ':'')+'onclick="pushEnable()">'+(pushBusy?'Working...':'Turn on reliable alarms')+'</button>';
  if(pushMsg)h+='<div class="mu" style="margin-top:6px;font-size:13px">'+esc(pushMsg)+'</div>';
  return h+'</div>';
}

function settings(){
  var subNav='<div class="sub-tabs">'
    +[['meds','Medicines'],['rx','Prescription'],['contacts','Contacts'],['alarm','Alarm'],['profiles','Profiles'],['cloud','Cloud Sync']].map(function(t){
      return '<button class="'+(setTab===t[0]?'on':'')+'" onclick="goSetTab(\''+t[0]+'\')">'+t[1]+'</button>';
    }).join('')
    +'</div>';

  var content='';

  if(setTab==='meds'){
    var l=S.meds.length?S.meds.map(function(m){return '<div class="item"><div><b>'+esc(m.n)+'</b><div class="mu">'+(m.t?fmt12(m.t):'No time set')+(m.dose?' • '+esc(m.dose):'')+'</div></div><button onclick="delMed('+m.id+')" style="padding:6px 10px;color:#b91c1c">Remove</button></div>'}).join(''):'<p class="mu">No medicines added yet for '+esc(S.name||'this profile')+'.</p>';
    content='<div class="card"><h2>Add Medicine for '+esc(S.name)+'</h2><label for="mn">Medicine name</label><input id="mn" placeholder="e.g., Metformin 500mg"><div class="row"><div><label>Time (12-Hour AM/PM)</label>'+render12HourPicker('nmt',newMedTime24,'updateNewMedTime12()')+'</div><div><label for="md">Dose (as prescribed)</label><input id="md" placeholder="e.g., 1 tablet"></div></div><div id="merr" class="err" hidden>Please enter a medicine name first</div><button class="p" style="width:100%;margin-bottom:12px" onclick="addMed()">Add Medicine</button>'
      +'<div style="border-top:1px solid #a7f3d0;padding-top:10px"><b>Saved Schedule ('+S.meds.length+')</b>'+l+'</div></div>';
  }
  else if(setTab==='rx'){
    content=renderPrescriptionWidget();
  }
  else if(setTab==='contacts'){
    content='<div class="card"><h2>WhatsApp, SMS & Gmail Reminder Contacts</h2>'
     +'<p class="mu" style="margin:-4px 0 12px">Enter Mobile Number and Gmail for <b>'+esc(S.name)+'</b> and <b>Caregiver</b> to send medicine reminder messages.</p>'
     +'<div style="font-weight:700;font-size:13px;margin-bottom:6px;color:#059669">Patient ('+esc(S.name)+') Contact Info</div>'
     +'<div class="row"><div><label for="sphone">My Mobile No. (WhatsApp/SMS)</label><input id="sphone" type="tel" placeholder="e.g., 9876543210" value="'+esc(S.phone||'')+'"></div>'
     +'<div><label for="semail">My Gmail / Email</label><input id="semail" type="email" placeholder="e.g., myname@gmail.com" oninput="$(\'cerr\').hidden=true" value="'+esc(S.email||'')+'"></div></div>'
     +'<div style="font-weight:700;font-size:13px;margin:6px 0;color:#059669">Caregiver Contact Info</div>'
     +'<div class="row"><div><label for="cgn">Caregiver Name</label><input id="cgn" placeholder="e.g., Mom / Caregiver" value="'+esc(S.sos.cg.n||'Caregiver')+'"></div>'
     +'<div><label for="cgp">Caregiver Mobile No.</label><input id="cgp" type="tel" placeholder="e.g., 9876543211" value="'+esc(S.sos.cg.p||'')+'"></div></div>'
     +'<label for="cge">Caregiver Gmail / Email</label><input id="cge" type="email" placeholder="e.g., caregiver@gmail.com" oninput="$(\'cerr\').hidden=true" value="'+esc(S.sos.cg.e||'')+'">'
     +'<div id="cerr" class="err" hidden></div>'
     +'<div class="switch-row" style="margin-bottom:10px"><div><b>Auto-Open WhatsApp at Alarm Time</b><div class="mu">Automatically open WhatsApp reminder message when alarm rings</div></div><input class="chk" type="checkbox" '+(APP.alarm.autoWhatsApp?'checked':'')+' onchange="updateAlarmSetting(\'autoWhatsApp\',this.checked)"></div>'
     +'<div class="row"><button class="p" onclick="saveMessagingInfo()">Save Contact Info</button><button type="button" onclick="testAllMessageChannels()">Test WhatsApp / Gmail</button></div>'
     +'<div id="msgSaved" class="mu" style="margin-top:8px;color:#0d9488;font-weight:600" hidden>Contact details saved!</div></div>';
  }
  else if(setTab==='alarm'){
    var permStatus=('Notification' in window)?Notification.permission:'unsupported';
    var permBadge=permStatus==='granted'?'<span class="badge b-ok">Allowed</span>':permStatus==='denied'?'<span class="badge b-wr">Blocked in Browser</span>':'<button style="padding:6px 10px" onclick="requestNotifPerm()">Enable</button>';
    var customBox=APP.alarm.tone==='custom'
      ?'<div class="custom-audio-box"><label for="cfile" style="margin-bottom:6px">Upload Custom Ringtone (MP3 / WAV / OGG, max 2.5 MB)</label>'
        +'<input id="cfile" type="file" accept="audio/*" style="margin-bottom:6px" onchange="handleCustomRingtone(this)">'
        +(APP.alarm.customName?'<div class="mu">Selected: <b>'+esc(APP.alarm.customName)+'</b></div>':'<div class="mu">No custom audio file uploaded yet.</div>')
        +'</div>'
      :'';
    content='<div class="card"><h2>Sound & Background Alarm Settings</h2>'
     +'<div class="switch-row"><div><b>Alarm Ringtone Sound</b><div class="mu">Play audio alert when medicine time arrives</div></div><input class="chk" type="checkbox" '+(APP.alarm.enabled?'checked':'')+' onchange="updateAlarmSetting(\'enabled\',this.checked)"></div>'
     +'<div class="switch-row"><div><b>Continuous Ring Until Stopped</b><div class="mu">Repeat alarm every few seconds until dismissed</div></div><input class="chk" type="checkbox" '+(APP.alarm.repeat?'checked':'')+' onchange="updateAlarmSetting(\'repeat\',this.checked)"></div>'
     +'<div class="switch-row"><div><b>Keep Screen Awake (Prevent Sleep)</b><div class="mu">Stops phone/PC from sleeping while MEDiMiND is open</div></div><input class="chk" type="checkbox" '+(APP.alarm.keepAwake?'checked':'')+' onchange="updateAlarmSetting(\'keepAwake\',this.checked)"></div>'
     +'<div class="switch-row"><div><b>Vibration Alert</b><div class="mu">Vibrate device on supported phones</div></div><input class="chk" type="checkbox" '+(APP.alarm.vibrate?'checked':'')+' onchange="updateAlarmSetting(\'vibrate\',this.checked)"></div>'
     +'<div class="switch-row"><div><b>Desktop / Browser Pop-up</b><div class="mu">Show system notification banner</div></div><div>'+permBadge+'</div></div>'
     +'<div style="margin-top:12px"><label for="atone">Alarm Ringtone Style (9 Options)</label>'
     +'<div class="row"><select id="atone" style="margin:0" onchange="updateAlarmSetting(\'tone\',this.value)">'
     +'<option value="chime"'+(APP.alarm.tone==='chime'?' selected':'')+'>Classic Medical Chime</option>'
     +'<option value="bell"'+(APP.alarm.tone==='bell'?' selected':'')+'>Gentle Double Bell</option>'
     +'<option value="harp"'+(APP.alarm.tone==='harp'?' selected':'')+'>Morning Harp Melody</option>'
     +'<option value="pager"'+(APP.alarm.tone==='pager'?' selected':'')+'>Hospital Pager Alert</option>'
     +'<option value="marimba"'+(APP.alarm.tone==='marimba'?' selected':'')+'>Soft Marimba Drops</option>'
     +'<option value="gong"'+(APP.alarm.tone==='gong'?' selected':'')+'>Zen Temple Gong</option>'
     +'<option value="siren"'+(APP.alarm.tone==='siren'?' selected':'')+'>Digital Pulse Siren</option>'
     +'<option value="beep"'+(APP.alarm.tone==='beep'?' selected':'')+'>Urgent Alarm Beep</option>'
     +'<option value="custom"'+(APP.alarm.tone==='custom'?' selected':'')+'>Custom Audio File (Upload MP3)</option>'
     +'</select><button class="p" onclick="testAlarm()">Test Alarm</button></div>'+customBox+'</div>'
     +pushCard()
     +'<div style="margin-top:14px;padding-top:12px;border-top:1px solid #a7f3d0"><b>Offline / Locked-Phone Backup</b><p class="mu" style="margin:4px 0 8px">Export your daily medicine schedule to your Phone/PC Calendar app so OS-level alarms ring even if the browser tab is closed.</p>'
     +'<button type="button" style="width:100%" onclick="downloadCalendarAlarms()">Add All Alarms to Phone/PC Calendar (.ics)</button></div></div>';
  }
  else if(setTab==='profiles'){
    var u=APP.users[APP.currentUser];
    var profList=u.profiles.map(function(p){
      var isAct=p.id===S.id;
      return '<div class="item"><div><b>'+esc(p.name)+'</b> <span class="badge '+(isAct?'b-ok':'b-ac')+'">'+(isAct?'Active':esc(p.relation))+'</span><div class="mu">'+(p.phone?esc(p.phone)+' • ':'')+(p.email?esc(p.email)+' • ':'')+p.meds.length+' medicines</div></div>'
        +'<div class="links">'
        +(!isAct?'<button style="padding:6px 10px" onclick="selectProfileFromMenu(\''+esc(p.id)+'\')">Switch</button>':'')
        +(u.profiles.length>1?'<button style="padding:6px 10px;color:#b91c1c" onclick="deleteProfile(\''+esc(p.id)+'\')">Delete</button>':'')
        +'</div></div>';
    }).join('');

    content='<div class="card"><h2>Edit Active Profile ('+esc(S.name)+')</h2><label for="sn">Name</label><input id="sn" autocomplete="name" placeholder="Enter name" value="'+esc(S.name)+'"><div class="row"><div><label for="sa">Age (years)</label><input id="sa" type="number" min="0" max="120" inputmode="numeric" value="'+esc(S.age)+'"></div><div><label for="sh">Height (cm)</label><input id="sh" type="number" min="30" max="260" inputmode="numeric" value="'+esc(S.height)+'"></div></div><button class="p" style="width:100%" onclick="saveProf()">Save Profile</button><div id="saved" class="mu" style="margin-top:8px;color:#0d9488;font-weight:600" hidden>Saved successfully</div></div>'
     +'<div class="card"><h2>Family & Multiple Profiles</h2>'
     +'<p class="mu" style="margin:-4px 0 12px">Manage separate medicine schedules & contacts for yourself and family members.</p>'
     +profList
     +'<div style="margin-top:14px;padding-top:14px;border-top:1px solid #a7f3d0"><b>Add New Profile</b>'
     +'<div class="row" style="margin-top:8px"><div><label for="npn">Member Name</label><input id="npn" placeholder="e.g., Mom, Dad, Father"></div>'
     +'<div><label for="npr">Relation</label><select id="npr"><option value="Self">Self</option><option value="Mother">Mother</option><option value="Father">Father</option><option value="Spouse">Spouse</option><option value="Child">Child</option><option value="Grandparent">Grandparent</option><option value="Other">Other</option></select></div></div>'
     +'<div class="row"><div><label for="npp">Mobile No. (WhatsApp/SMS)</label><input id="npp" type="tel" placeholder="e.g., 9876543210"></div>'
     +'<div><label for="npe">Gmail / Email</label><input id="npe" type="email" placeholder="e.g., member@gmail.com"></div></div>'
     +'<label for="npa">Age (optional)</label><input id="npa" type="number" min="0" max="120" placeholder="e.g., 55">'
     +'<div id="perr" class="err" hidden></div>'
     +'<button class="p" style="width:100%" onclick="addNewProfile()">Add Profile</button></div></div>';
  }
  else if(setTab==='cloud'){
    content='<div class="card"><h2>Cloud Sync & Security</h2>'
     +'<p class="mu" style="margin:-4px 0 12px">Your data syncs with your Node.js + MongoDB backend (default: <code>http://localhost:3000</code>) using your login JWT token.</p>'
     +'<label for="curl">Backend Server URL</label>'
     +'<input id="curl" placeholder="http://localhost:3000" value="'+esc(APP.cloudUrl)+'">'
     +'<div class="row"><button class="p" onclick="saveCloudUrl()">Save & Sync Now</button><button type="button" onclick="manualCloudSync()">Refresh from Backend</button></div>'
     +(cloudStatus?'<div class="mu" style="margin-top:8px;font-weight:600;color:#059669">'+esc(cloudStatus)+'</div>':'')
     +'</div>'
     +'<div class="card"><h2>Manual File Backup & Restore</h2>'
     +'<p class="mu" style="margin:-4px 0 12px">Download a portable backup file of your account and restore it anytime on any device without internet setup.</p>'
     +'<div class="row"><button type="button" onclick="exportBackupFile()">Download Backup (.json)</button>'
     +'<label class="btn" style="margin:0;cursor:pointer">Restore Backup File<input type="file" accept=".json,application/json" hidden onchange="importBackupFile(this)"></label></div>'
     +'</div>';
  }

  return '<h2 class="pt" style="margin-bottom:12px">Settings</h2>'+subNav+content;
}

function saveMessagingInfo(){
  var myEmail=$('semail').value.trim();
  var cgEmail=$('cge').value.trim();
  var err=$('cerr');
  if(myEmail && !isValidEmail(myEmail)){
    err.textContent='Invalid Patient Email: Please enter a valid address like name@gmail.com.';
    err.hidden=false;
    return;
  }
  if(cgEmail && !isValidEmail(cgEmail)){
    err.textContent='Invalid Caregiver Email: Please enter a valid address like caregiver@gmail.com.';
    err.hidden=false;
    return;
  }
  S.phone=$('sphone').value.trim();
  S.email=myEmail;
  S.sos.cg.n=$('cgn').value.trim()||'Caregiver';
  S.sos.cg.p=$('cgp').value.trim();
  S.sos.cg.e=cgEmail;
  persist();
  draw();
  var el=$('msgSaved');
  if(el){el.hidden=false;setTimeout(function(){if($('msgSaved'))$('msgSaved').hidden=true},2500);}
}

function saveProf(){S.name=$('sn').value.trim()||S.name;S.age=$('sa').value.trim();S.height=$('sh').value.trim();persist();draw();$('saved').hidden=false;setTimeout(function(){var e=$('saved');if(e)e.hidden=true},2000)}
function addMed(){var n=$('mn').value.trim();if(!n){$('merr').hidden=false;return}
  var chosenTime=read12HourPicker('nmt');
  S.meds.push({id:Date.now(),n:n,dose:$('md').value.trim(),t:chosenTime,c:Date.now()});persist();
  try{if('Notification' in window&&Notification.permission==='default')Notification.requestPermission()}catch(e){ log.warn('notification perm', e); }draw()}
function delMed(id){S.meds=S.meds.filter(function(m){return m.id!==id});persist();draw()}

function updateHeader(){
  var topAct=$('topActions');
  var brandEl=document.querySelector('header.top .brand');
  if(brandEl)brandEl.style.display=(APP.currentUser&&S)?'':'none';
  var drawerHost=$('drawerHost');
  if(!APP.currentUser||!S){
    profMenuOpen=false;
    topAct.style.display='none';
    topAct.innerHTML='';
    drawerHost.innerHTML='';
    return;
  }
  var u=APP.users[APP.currentUser];
  var initials=getInitials(S.name);

  var itemsHtml=u.profiles.map(function(p){
    var isAct=p.id===S.id;
    var pInit=getInitials(p.name);
    var medCount=Array.isArray(p.meds)?p.meds.length:0;
    var subText=(p.relation||'Member')+' · '+medCount+(medCount===1?' med':' meds');
    return '<button type="button" class="prof-item '+(isAct?'is-active':'')+'" onclick="selectProfileFromMenu(\''+esc(p.id)+'\')">'
      +'<span class="prof-item-left">'
      +'<span class="prof-avatar" style="width:26px;height:26px;font-size:11px">'+esc(pInit)+'</span>'
      +'<span><span class="prof-item-title" style="display:block">'+esc(p.name||'Unnamed')+'</span>'
      +'<span class="prof-item-sub" style="display:block">'+esc(subText)+'</span></span>'
      +'</span>'
      +(isAct?'<span class="prof-check">✓</span>':'')
      +'</button>';
  }).join('');

  var menuPopover=profMenuOpen
    ?'<div class="prof-menu" role="menu">'
      +'<div class="prof-menu-head">Switch Profile ('+u.profiles.length+')</div>'
      +itemsHtml
      +'<div class="prof-menu-divider"></div>'
      +'<button type="button" class="prof-add-btn" onclick="openAddProfileFromMenu()">+ Add New Profile</button>'
      +'</div>'
    :'';

  topAct.style.display='flex';
  topAct.innerHTML='<div class="prof-wrap">'
    +'<button type="button" class="prof-btn" aria-expanded="'+(profMenuOpen?'true':'false')+'" onclick="event.stopPropagation();toggleProfMenu()">'
    +'<span class="prof-avatar">'+esc(initials)+'</span>'
    +'<span class="prof-name">'+esc(S.name||'Profile')+'</span>'
    +'<span class="prof-caret"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg></span>'
    +'</button>'
    +menuPopover
    +'</div>'
    +'<button class="menu-btn" aria-label="Menu" onclick="toggleMenu()">'
    +'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>'
    +'</button>';

  if(menuOpen){
    var N=[['home','Home'],['reports','Reports'],['info','Info'],['emerg','Emergency'],['settings','Settings']];
    var navItems=N.map(function(x){
      return '<button class="'+(x[0]===tab?'on':'')+'" onclick="go(\''+x[0]+'\')">'+x[1]+'</button>';
    }).join('');
    drawerHost.innerHTML='<div class="drawer-backdrop" onclick="toggleMenu(false)"></div>'
      +'<aside class="drawer">'
      +'<div>'
      +'<div class="drawer-head"><b>Menu</b><button style="padding:4px 10px" onclick="toggleMenu(false)">Close</button></div>'
      +'<nav class="drawer-nav">'+navItems+'</nav>'
      +'</div>'
      +'<div class="drawer-foot"><button class="btn-logout" onclick="logout()">Logout</button></div>'
      +'</aside>';
  }else{
    drawerHost.innerHTML='';
  }
}

function draw(){
  updateHeader();
  if(!APP.currentUser||!S){
    $('view').innerHTML=authView();
    return;
  }
  $('view').innerHTML=tab==='home'?home():tab==='reports'?reports():tab==='info'?info():tab==='emerg'?emerg():settings();
}

loadApp();
syncActiveProfile();
if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
  navigator.serviceWorker.register('sw.js').catch((e) => log.warn('sw register', e));
  navigator.serviceWorker.ready.then((r) => { swReg = r; }).catch(() => {});
  navigator.serviceWorker.addEventListener('message', (ev) => {
    const d = ev.data || {};
    if (d.type === 'markTaken') { markFromAlarm(d.profile, Number(d.med)); stopAlarmSound(); }
  });
}
startBackgroundWorker();
manageWakeLock();
check();
draw();
