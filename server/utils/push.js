const http2 = require('http2');
const jwt = require('jsonwebtoken');
const db = require('../db');

// Notificação no celular pelo Firebase Cloud Messaging (API HTTP v1).
// Precisa da variável FIREBASE_SERVICE_ACCOUNT com o JSON da conta de serviço
// do projeto Firebase (Configurações do projeto → Contas de serviço → Gerar
// nova chave privada). Sem ela, nada é enviado e o app segue normal.

let account = null;
try{
  if(process.env.FIREBASE_SERVICE_ACCOUNT) account = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
}catch(e){
  console.warn('[push] FIREBASE_SERVICE_ACCOUNT inválida:', e.message);
}

let cachedToken = null;
let cachedUntil = 0;

async function accessToken(){
  if(cachedToken && Date.now() < cachedUntil) return cachedToken;
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign({
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }, account.private_key, { algorithm: 'RS256' });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  if(!res.ok) throw new Error(`token do Google: ${res.status}`);
  const body = await res.json();
  cachedToken = body.access_token;
  cachedUntil = Date.now() + (body.expires_in - 120) * 1000;
  return cachedToken;
}

async function sendToToken(token, { title, body, data }){
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await accessToken()}` },
    body: JSON.stringify({
      message: {
        token,
        notification: { title, body },
        data: data || {},
        android: { priority: 'high', notification: { channel_id: 'myk7', color: '#D6B26E' } },
        apns: { payload: { aps: { sound: 'default' } } },
      },
    }),
  });
  if(res.ok) return;
  // aparelho desinstalou o app ou o token expirou: esquece o token
  if(res.status === 404 || res.status === 400){
    const err = await res.json().catch(() => null);
    const code = err && err.error && err.error.details && err.error.details.map(d => d.errorCode).join(',');
    if(res.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(code || '')){
      db.prepare('DELETE FROM push_tokens WHERE token = ?').run(token);
      return;
    }
  }
  console.warn('[push] envio falhou:', res.status);
}

// iPhone: vai direto pela Apple (APNs), com a chave .p8 do Apple Developer.
// APNS_KEY = conteúdo do AuthKey_XXXX.p8, APNS_KEY_ID = o Key ID dela.
// Builds do TestFlight e da App Store usam o APNs de produção.
const apns = process.env.APNS_KEY && process.env.APNS_KEY_ID ? {
  key: process.env.APNS_KEY.replace(/\\n/g, '\n'),
  keyId: process.env.APNS_KEY_ID,
  teamId: process.env.APNS_TEAM_ID || 'NFDPW82A49',
  topic: process.env.APNS_TOPIC || 'br.com.ntech.myk7',
} : null;

let apnsJwt = null;
let apnsJwtUntil = 0;
function apnsToken(){
  // a Apple aceita o mesmo token por até 1 h; renova a cada 50 min
  if(apnsJwt && Date.now() < apnsJwtUntil) return apnsJwt;
  apnsJwt = jwt.sign({ iss: apns.teamId, iat: Math.floor(Date.now() / 1000) }, apns.key, { algorithm: 'ES256', keyid: apns.keyId });
  apnsJwtUntil = Date.now() + 50 * 60 * 1000;
  return apnsJwt;
}

let apnsSession = null;
function apnsClient(){
  if(!apnsSession || apnsSession.closed || apnsSession.destroyed){
    apnsSession = http2.connect('https://api.push.apple.com');
    apnsSession.on('error', () => { apnsSession = null; });
    apnsSession.on('goaway', () => { apnsSession = null; });
    apnsSession.unref();
  }
  return apnsSession;
}

function sendToApns(token, { title, body, data }){
  return new Promise((resolve, reject) => {
    const req = apnsClient().request({
      ':method': 'POST',
      ':path': `/3/device/${token}`,
      authorization: `bearer ${apnsToken()}`,
      'apns-topic': apns.topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'content-type': 'application/json',
    });
    let status = 0;
    let reply = '';
    req.setEncoding('utf8');
    req.on('response', (h) => { status = h[':status']; });
    req.on('data', (c) => { reply += c; });
    req.on('end', () => {
      if(status === 200) return resolve();
      // app desinstalado ou token de outro ambiente: esquece o token
      if(status === 410 || /BadDeviceToken|Unregistered|DeviceTokenNotForTopic/.test(reply)){
        db.prepare('DELETE FROM push_tokens WHERE token = ?').run(token);
        return resolve();
      }
      console.warn('[push] APNs falhou:', status, reply);
      resolve();
    });
    req.on('error', reject);
    req.end(JSON.stringify({ aps: { alert: { title, body }, sound: 'default' }, ...(data || {}) }));
  });
}

// envia pra todos os aparelhos da pessoa, sem travar a resposta da rota
function sendPush(userId, payload){
  if((!account && !apns) || !userId) return;
  const tokens = db.prepare('SELECT token, platform FROM push_tokens WHERE user_id = ?').all(userId);
  tokens.forEach(t => {
    const send = t.platform === 'ios'
      ? (apns ? sendToApns(t.token, payload) : null)
      : (account ? sendToToken(t.token, payload) : null);
    if(send) send.catch(e => console.warn('[push]', e.message));
  });
}

const TEXTS = {
  follow: 'começou a seguir você',
  comment: 'comentou numa escuta sua',
  like: 'curtiu seu comentário',
  listen: 'registrou uma escuta nova',
  reaction: 'reagiu a uma escuta sua',
  mention: 'mencionou você num comentário',
  post: 'postou um momento novo',
  post_like: 'curtiu seu momento',
  post_comment: 'comentou no seu momento',
  follow_request: 'pediu pra seguir você',
  follow_accept: 'aceitou seu pedido pra seguir',
};

function pushForNotification({ userId, actorId, type, entryId }){
  if(!account && !apns) return;
  if(type === 'listen'){
    // escuta de quem você segue: a pessoa pode desligar nas configurações
    const prefs = db.prepare('SELECT push_listens FROM users WHERE id = ?').get(userId);
    if(!prefs || !prefs.push_listens) return;
    const actor = db.prepare('SELECT username FROM users WHERE id = ?').get(actorId);
    const e = entryId ? db.prepare('SELECT item_title, item_artist, note FROM diary_entries WHERE id = ?').get(entryId) : null;
    if(!actor || !e) return;
    const disco = [e.item_title, e.item_artist].filter(Boolean).join(' — ');
    const body = e.note && e.note.trim()
      ? `${actor.username} escreveu uma resenha de ${disco}`
      : `${actor.username} registrou uma escuta: ${disco}`;
    sendPush(userId, { title: 'MyK7', body: body.slice(0, 180), data: { view: 'notifications' } });
    return;
  }
  if(type === 'memory'){
    sendPush(userId, { title: 'MyK7', body: 'uma lembrança musical de 1 ano atrás te espera', data: { view: 'notifications' } });
    return;
  }
  const actor = db.prepare('SELECT username FROM users WHERE id = ?').get(actorId);
  const who = actor ? actor.username : 'alguém';
  sendPush(userId, { title: 'MyK7', body: `${who} ${TEXTS[type] || 'interagiu com você'}`, data: { view: 'notifications' } });
}

// diagnóstico sem expor nada: a chave carregou? o Google aceita a chave?
// o FCM responde ao envio com token falso (prova que projeto e permissão batem)
async function pushStatus(){
  if(!process.env.FIREBASE_SERVICE_ACCOUNT) return { push: 'sem variável FIREBASE_SERVICE_ACCOUNT' };
  if(!account || !account.private_key || !account.client_email || !account.project_id) return { push: 'variável com JSON inválido' };
  try{ await accessToken(); }catch(e){ return { push: 'Google recusou a chave', detail: e.message }; }
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await accessToken()}` },
    body: JSON.stringify({ validate_only: true, message: { token: 'teste-invalido', notification: { title: 't', body: 't' } } }),
  });
  if(res.status === 403) return { push: 'chave sem permissão no FCM (API do Cloud Messaging desligada?)' };
  if(res.status === 404 && !(await res.text()).includes('UNREGISTERED')) return { push: 'projeto não encontrado no FCM' };
  const devices = db.prepare('SELECT COUNT(*) AS n FROM push_tokens').get().n;
  const iphones = db.prepare("SELECT COUNT(*) AS n FROM push_tokens WHERE platform = 'ios'").get().n;
  let ios = 'sem APNS_KEY/APNS_KEY_ID';
  if(apns){
    try{ apnsToken(); ios = 'ok'; }catch(e){ ios = 'chave APNs inválida'; }
  }
  return { push: 'ok', project: account.project_id, devices, ios, iphones };
}

module.exports = { sendPush, pushForNotification, pushStatus };
