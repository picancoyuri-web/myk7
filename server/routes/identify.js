const express = require('express');
const crypto = require('crypto');
const requireAuth = require('../middleware/requireAuth');

const router = express.Router();

// "Que música é essa?": o reconhecimento roda no próprio celular com o
// ShazamKit (grátis, sem limite). O iPhone não precisa de nada daqui; o
// Android precisa de um "developer token" da Apple, que é um JWT assinado com
// a chave .p8 do Apple Developer. Variáveis no Render:
//   APPLE_TEAM_ID       Team ID da conta Apple Developer
//   SHAZAM_KEY_ID       Key ID da chave com "Media Services" marcado
//   SHAZAM_PRIVATE_KEY  conteúdo do .p8 (com as linhas BEGIN/END)
const TOKEN_DAYS = 30;

function env(name){
  // tolera espaço, quebra de linha ou aspas que vêm junto ao colar no Render
  return String(process.env[name] || '').trim().replace(/^["']|["']$/g, '');
}

function privateKey(){
  // o Render às vezes guarda as quebras de linha como "\n" literal
  const pem = env('SHAZAM_PRIVATE_KEY').replace(/\\n/g, '\n');
  return pem ? crypto.createPrivateKey(pem) : null;
}

function b64url(obj){ return Buffer.from(JSON.stringify(obj)).toString('base64url'); }

let cached = null; // { token, exp }
function developerToken(){
  const now = Math.floor(Date.now() / 1000);
  if(cached && cached.exp - now > 24 * 3600) return cached;
  const teamId = env('APPLE_TEAM_ID'), keyId = env('SHAZAM_KEY_ID'), key = privateKey();
  if(!teamId || !keyId || !key) return null;
  const exp = now + TOKEN_DAYS * 24 * 3600;
  const unsigned = `${b64url({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${b64url({ iss: teamId, iat: now, exp })}`;
  // ES256 em JWT usa a assinatura "crua" (r||s), não DER
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  cached = { token: `${unsigned}.${sig}`, exp };
  return cached;
}

router.get('/token', requireAuth, (req, res) => {
  try{
    const t = developerToken();
    if(!t) return res.status(503).json({ error: 'identificação de música ainda não está disponível.' });
    res.json({ token: t.token, expiresAt: t.exp });
  }catch(e){
    console.warn('[identificar] token do Shazam falhou:', e.message);
    res.status(503).json({ error: 'identificação de música ainda não está disponível.' });
  }
});

module.exports = router;
