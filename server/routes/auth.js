const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../db');
const requireAuth = require('../middleware/requireAuth');
const rateLimit = require('../utils/rateLimit');
const { serializeUser } = require('../utils/serialize');
const { USERNAME_RE, EMAIL_RE, cleanString } = require('../utils/validate');

let nodemailer = null;
try{ nodemailer = require('nodemailer'); }catch(e){ /* opcional — sem nodemailer instalado, o link só vai pro log */ }

const router = express.Router();
const { COOKIE_NAME } = requireAuth;

const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 dias
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 72; // o bcrypt ignora o que passar de 72 bytes

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'muitas tentativas de login — espere uns minutos e tente de novo.' });
// mesmo trocando de IP, uma conta só aguenta um tanto de tentativas por hora
const accountLoginLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 20,
  message: 'muitas tentativas nessa conta — espere um pouco e tente de novo.',
  key: req => typeof (req.body || {}).identifier === 'string' ? 'conta:' + req.body.identifier.trim().toLowerCase() : null,
});
const signupLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: 'muitos cadastros a partir daqui — tente de novo mais tarde.' });
const emailLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, message: 'muitos pedidos de e-mail — espere um pouco antes de pedir de novo.' });

const { cookieOpts } = require('../utils/cookies');

function startSession(req, res, user){
  const token = jwt.sign(
    { uid: user.id, sv: user.session_version || 0 },
    process.env.JWT_SECRET,
    { expiresIn: '30d', jwtid: crypto.randomBytes(16).toString('hex') }
  );
  res.cookie(COOKIE_NAME, token, { ...cookieOpts(req), maxAge: SESSION_MAX_AGE });
}

function hashToken(token){
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function passwordError(password){
  if(typeof password !== 'string' || password.length < PASSWORD_MIN) return `a senha precisa ter pelo menos ${PASSWORD_MIN} caracteres.`;
  if(Buffer.byteLength(password) > PASSWORD_MAX) return `a senha pode ter no máximo ${PASSWORD_MAX} caracteres.`;
  return null;
}

function frontendUrl(){
  // FRONTEND_ORIGIN pode ter várias origens separadas por vírgula — o link
  // dos e-mails usa a primeira
  const first = (process.env.FRONTEND_ORIGIN || '').split(',')[0].trim();
  return (first || 'http://localhost:3001').replace(/\/$/, '');
}

router.post('/signup', signupLimiter, async (req, res, next) => {
  try{
    const body = req.body || {};
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const { password } = body;
    const nationality = cleanString(body.nationality, 60);
    const genres = Array.isArray(body.genres)
      ? [...new Set(body.genres.filter(g => typeof g === 'string' && g.trim()).map(g => g.trim().slice(0, 40)))].slice(0, 30)
      : [];

    if(!username || !email || !password) return res.status(400).json({ error: 'preencha usuário, e-mail e senha.' });
    if(!USERNAME_RE.test(username)) return res.status(400).json({ error: 'o nome de usuário precisa ter de 3 a 30 caracteres, só letras, números, ponto ou _ (sem espaço nem acento).' });
    if(!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ error: 'e-mail inválido.' });
    const pwErr = passwordError(password);
    if(pwErr) return res.status(400).json({ error: pwErr });
    if(!nationality) return res.status(400).json({ error: 'escolha sua nacionalidade.' });
    if(genres.length === 0) return res.status(400).json({ error: 'escolha pelo menos um estilo musical.' });
    if(body.acceptedTerms !== true) return res.status(400).json({ error: 'pra criar a conta, aceite os Termos de Uso e a Política de Privacidade.' });

    const existing = db.prepare(
      'SELECT id FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE'
    ).get(username, email);
    if(existing) return res.status(409).json({ error: 'usuário ou e-mail já cadastrado.' });

    const hash = await bcrypt.hash(password, 10);
    const info = db.prepare(
      "INSERT INTO users (username, email, password_hash, nationality, genres, terms_accepted_at, discoverable) VALUES (?,?,?,?,?,datetime('now'),0)"
    ).run(username, email, hash, nationality, JSON.stringify(genres));

    let user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    startSession(req, res, user);

    // manda o código de confirmação. Só exige confirmar se o e-mail saiu de
    // fato — sem SMTP (ou com ele fora do ar) a pessoa não fica presa
    let verificationSent = false;
    try{ verificationSent = await sendVerificationCode(user); }
    catch(e){ console.error('não deu pra mandar o código de confirmação:', e.message); }
    if(verificationSent){
      db.prepare('UPDATE users SET email_verify_required = 1 WHERE id = ?').run(user.id);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    }
    res.status(201).json({ user: serializeUser(user), verificationSent });
  }catch(e){
    next(e);
  }
});

// hash fixo pra comparar quando o usuário não existe — assim a resposta
// demora o mesmo tanto e não dá pra descobrir quais contas existem pelo tempo
const DUMMY_HASH = bcrypt.hashSync('cassete-dummy-password', 10);

router.post('/login', loginLimiter, accountLoginLimiter, async (req, res, next) => {
  try{
    const { identifier, password } = req.body || {};
    if(typeof identifier !== 'string' || typeof password !== 'string' || !identifier.trim() || !password){
      return res.status(400).json({ error: 'preencha usuário/e-mail e senha.' });
    }
    const id = identifier.trim();

    const row = db.prepare(
      'SELECT * FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE'
    ).get(id, id);
    const ok = await bcrypt.compare(password, row ? row.password_hash : DUMMY_HASH);
    if(!row || !ok){
      return res.status(401).json({ error: 'usuário/e-mail ou senha incorretos.' });
    }

    startSession(req, res, row);
    res.json({ user: serializeUser(row) });
  }catch(e){
    next(e);
  }
});

router.post('/logout', (req, res) => {
  // invalida o token desta sessão no servidor (não só apaga o cookie), pra
  // uma cópia dele não continuar valendo até vencer
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if(token){
    try{
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      if(payload.jti && payload.exp){
        db.prepare('INSERT OR IGNORE INTO revoked_sessions (jti, expires_at) VALUES (?, ?)').run(payload.jti, payload.exp * 1000);
      }
    }catch(e){ /* token inválido ou vencido — não tem o que revogar */ }
    db.prepare('DELETE FROM revoked_sessions WHERE expires_at < ?').run(Date.now());
  }
  // sem maxAge aqui: no Express 4, passar maxAge pro clearCookie recria o
  // cookie com validade nova em vez de apagar
  res.clearCookie(COOKIE_NAME, cookieOpts(req));
  res.status(204).end();
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: serializeUser(req.user) });
});

// trocar a senha estando logado (pede a atual). Derruba as outras sessões
// e renova a desta, pra quem trocou não ser deslogado.
router.post('/change-password', requireAuth, loginLimiter, async (req, res, next) => {
  try{
    const { currentPassword, newPassword } = req.body || {};
    if(typeof currentPassword !== 'string' || !currentPassword) return res.status(400).json({ error: 'digite sua senha atual.' });
    const pwErr = passwordError(newPassword);
    if(pwErr) return res.status(400).json({ error: pwErr });

    const ok = await bcrypt.compare(currentPassword, req.user.password_hash);
    if(!ok) return res.status(401).json({ error: 'a senha atual está incorreta.' });

    const hash = await bcrypt.hash(newPassword, 10);
    db.prepare('UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?').run(hash, req.user.id);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    startSession(req, res, user);
    res.json({ ok: true, message: 'senha alterada.' });
  }catch(e){
    next(e);
  }
});

function getMailTransport(){
  if(!nodemailer || !process.env.SMTP_HOST) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
}

// ---------- confirmação de e-mail por código de 6 dígitos ----------
// é um app, então link no e-mail não serve: a pessoa digita o código na tela
const VERIFY_CODE_TTL = 30 * 60 * 1000; // 30 minutos
const VERIFY_MAX_ATTEMPTS = 5;

function verifyCodeHash(userId, code){
  return hashToken(`${userId}:${code}`);
}

// devolve true se o e-mail foi enviado de verdade
async function sendVerificationCode(user){
  const transport = getMailTransport();
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const expiresAt = new Date(Date.now() + VERIFY_CODE_TTL).toISOString();

  db.prepare('DELETE FROM email_verifications WHERE user_id = ?').run(user.id);
  db.prepare('INSERT INTO email_verifications (user_id, token_hash, expires_at) VALUES (?,?,?)')
    .run(user.id, verifyCodeHash(user.id, code), expiresAt);

  if(!transport){
    // sem SMTP configurado — o código vai só pro log, útil em desenvolvimento
    console.log('[confirmação de e-mail] SMTP não configurado — código pra', user.email, ':', code);
    return false;
  }
  await transport.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: user.email,
    subject: `${code} é o seu código do MyK7`,
    text:
      `Oi, ${user.username}! Seu código pra confirmar o e-mail no MyK7 é:\n\n` +
      `${code}\n\n` +
      'Digite ele no app. O código vale por 30 minutos.\n\n' +
      'Se você não criou essa conta, pode ignorar esse e-mail.',
    html: verificationEmailHtml(user.username, code),
  });
  return true;
}

function verificationEmailHtml(username, code){
  const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!doctype html><html><body style="margin:0;background:#0D0B09;padding:32px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
    <table role="presentation" width="100%" style="max-width:440px;background:#1A1511;border:1px solid #3A2F24;border-radius:20px;" cellspacing="0" cellpadding="0">
      <tr><td style="padding:32px 28px 8px;color:#D6B26E;font-size:13px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;">MyK7</td></tr>
      <tr><td style="padding:0 28px;color:#F6EFE3;font-size:22px;font-weight:700;line-height:1.3;">Confirme seu e-mail</td></tr>
      <tr><td style="padding:10px 28px 0;color:#BFB3A2;font-size:15px;line-height:1.5;">Oi, ${esc(username)}! Digite este código no app pra terminar seu cadastro:</td></tr>
      <tr><td align="center" style="padding:24px 28px;">
        <div style="display:inline-block;background:#0D0B09;border:1px solid #D6B26E;border-radius:14px;padding:16px 24px;color:#F6EFE3;font-size:34px;font-weight:800;letter-spacing:.32em;font-family:Menlo,Consolas,monospace;">${esc(code)}</div>
      </td></tr>
      <tr><td style="padding:0 28px 30px;color:#8C8072;font-size:13px;line-height:1.5;">O código vale por 30 minutos. Se você não criou uma conta no MyK7, pode ignorar este e-mail.</td></tr>
    </table>
  </td></tr></table></body></html>`;
}

const verifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: 'muitas tentativas — espere uns minutos e tente de novo.' });

router.post('/verify-email', requireAuth, verifyLimiter, (req, res) => {
  if(req.user.email_verified) return res.json({ ok: true, user: serializeUser(req.user) });
  const code = typeof (req.body || {}).code === 'string' ? req.body.code.replace(/\D/g, '') : '';
  if(code.length !== 6) return res.status(400).json({ error: 'o código tem 6 números.' });

  const row = db.prepare('SELECT * FROM email_verifications WHERE user_id = ?').get(req.user.id);
  if(!row || new Date(row.expires_at).getTime() < Date.now()){
    return res.status(400).json({ error: 'esse código venceu — toque em "reenviar código".' });
  }
  if(row.attempts >= VERIFY_MAX_ATTEMPTS){
    return res.status(429).json({ error: 'muitas tentativas erradas — peça um código novo.' });
  }
  if(row.token_hash !== verifyCodeHash(req.user.id, code)){
    db.prepare('UPDATE email_verifications SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    const left = VERIFY_MAX_ATTEMPTS - row.attempts - 1;
    return res.status(400).json({ error: left > 0 ? `código errado — confira o e-mail (${left} ${left === 1 ? 'tentativa restante' : 'tentativas restantes'}).` : 'código errado — peça um código novo.' });
  }

  db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(req.user.id);
  db.prepare('DELETE FROM email_verifications WHERE user_id = ?').run(req.user.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ ok: true, message: 'e-mail confirmado!', user: serializeUser(user) });
});

router.post('/resend-verification', requireAuth, emailLimiter, async (req, res) => {
  if(req.user.email_verified) return res.json({ ok: true, message: 'seu e-mail já está confirmado.' });
  let sent = false;
  try{ sent = await sendVerificationCode(req.user); }
  catch(e){ console.error('não deu pra reenviar o código:', e.message); }
  if(!sent) return res.status(503).json({ error: 'não deu pra mandar o e-mail agora — tente de novo daqui a pouco.' });
  res.json({ ok: true, message: `mandamos um código novo pra ${req.user.email}.` });
});

// errou o e-mail no cadastro: troca (só enquanto ainda não confirmou) e manda o código pro novo
router.post('/change-email', requireAuth, emailLimiter, async (req, res, next) => {
  try{
    if(req.user.email_verified) return res.status(400).json({ error: 'seu e-mail já está confirmado.' });
    const email = typeof (req.body || {}).email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if(!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ error: 'e-mail inválido.' });
    const taken = db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id != ?').get(email, req.user.id);
    if(taken) return res.status(409).json({ error: 'esse e-mail já está em outra conta.' });

    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, req.user.id);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    let sent = false;
    try{ sent = await sendVerificationCode(user); }
    catch(e){ console.error('não deu pra mandar o código pro e-mail novo:', e.message); }
    res.json({
      ok: true, sent, user: serializeUser(user),
      message: sent ? `mandamos o código pra ${email}.` : 'e-mail trocado, mas não deu pra mandar o código agora — toque em "reenviar".',
    });
  }catch(e){
    next(e);
  }
});

// diagnóstico: diz se o envio de e-mail está funcionando (sem mostrar nada secreto)
router.get('/email-status', async (req, res) => {
  const transport = getMailTransport();
  if(!transport) return res.json({ email: 'sem SMTP' });
  try{ await transport.verify(); res.json({ email: 'ok' }); }
  catch(e){ res.json({ email: 'erro', detail: e.code || 'falha ao conectar' }); }
});

router.post('/forgot-password', emailLimiter, async (req, res, next) => {
  try{
    const email = typeof (req.body || {}).email === 'string' ? req.body.email.trim() : '';
    // resposta sempre genérica — não revela se o e-mail existe na base ou não
    const genericReply = () => res.json({
      ok: true,
      message: 'se esse e-mail existir na nossa base, você vai receber um link em instantes.',
    });
    if(!email) return genericReply();

    const user = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email);
    if(!user) return genericReply();

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // válido por 1 hora

    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
    db.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?,?,?)')
      .run(user.id, hashToken(token), expiresAt);

    const resetUrl = `${frontendUrl()}/?reset=${token}`;
    const transport = getMailTransport();

    if(transport){
      try{
        await transport.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER,
          to: user.email,
          subject: 'Redefinir sua senha no Cassete',
          text:
            'Alguém (esperamos que você) pediu pra redefinir a senha da sua conta no Cassete.\n\n' +
            `Clique no link abaixo pra escolher uma senha nova (válido por 1 hora):\n${resetUrl}\n\n` +
            'Se não foi você, pode ignorar esse e-mail — sua senha continua a mesma.',
        });
      }catch(e){
        console.error('não deu pra enviar o e-mail de redefinição:', e.message);
      }
    } else {
      // sem SMTP configurado (ex: ainda em desenvolvimento) — o link vai só
      // pro log do servidor, pra dar pra testar sem precisar mandar e-mail de verdade
      console.log('[reset de senha] SMTP não configurado — link pra', user.email, ':', resetUrl);
    }

    genericReply();
  }catch(e){
    next(e);
  }
});

router.post('/reset-password', loginLimiter, async (req, res, next) => {
  try{
    const { token, password } = req.body || {};
    if(typeof token !== 'string' || !token || !password) return res.status(400).json({ error: 'preencha os dados pra redefinir a senha.' });
    const pwErr = passwordError(password);
    if(pwErr) return res.status(400).json({ error: pwErr });

    const row = db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(hashToken(token));
    if(!row || new Date(row.expires_at).getTime() < Date.now()){
      return res.status(400).json({ error: 'link inválido ou expirado — peça um novo.' });
    }

    const hash = await bcrypt.hash(password, 10);
    // troca a senha e derruba todas as sessões antigas dessa conta. Quem
    // chegou aqui abriu o link do e-mail, então o e-mail também fica confirmado.
    db.prepare('UPDATE users SET password_hash = ?, session_version = session_version + 1, email_verified = 1 WHERE id = ?').run(hash, row.user_id);
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(row.user_id);

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
    startSession(req, res, user);
    res.json({ user: serializeUser(user) });
  }catch(e){
    next(e);
  }
});

module.exports = router;
