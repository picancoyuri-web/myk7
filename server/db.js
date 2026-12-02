const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'cassete.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  nationality TEXT,
  genres TEXT NOT NULL DEFAULT '[]',
  avatar TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS follows (
  follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (follower_id, followee_id)
);

CREATE TABLE IF NOT EXISTS diary_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  item_type TEXT,
  item_title TEXT,
  item_artist TEXT,
  item_genre TEXT,
  item_year TEXT,
  item_sp TEXT,
  item_preview_url TEXT,
  rating INTEGER NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS diary_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES diary_entries(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT,
  photo TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS comment_likes (
  comment_id INTEGER NOT NULL REFERENCES diary_comments(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (comment_id, user_id)
);

CREATE TABLE IF NOT EXISTS entry_reactions (
  entry_id INTEGER NOT NULL REFERENCES diary_entries(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (entry_id, user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL, -- 'follow' | 'comment' | 'like' | 'reaction' | 'memory'
  entry_id INTEGER REFERENCES diary_entries(id) ON DELETE CASCADE,
  comment_id INTEGER REFERENCES diary_comments(id) ON DELETE CASCADE,
  read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS email_verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_diary_user ON diary_entries(user_id);
CREATE INDEX IF NOT EXISTS idx_diary_created ON diary_entries(created_at);
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(from_id, to_id);
CREATE INDEX IF NOT EXISTS idx_comments_entry ON diary_comments(entry_id);
CREATE INDEX IF NOT EXISTS idx_reactions_entry ON entry_reactions(entry_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id);
CREATE INDEX IF NOT EXISTS idx_email_verifications_user ON email_verifications(user_id);
`);

// migração leve: se o banco já existia antes dessa coluna existir,
// adiciona ela sem apagar nada (CREATE TABLE IF NOT EXISTS não altera
// tabelas que já existem, então isso cobre quem já tinha o banco criado)
const userColumns = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
if(!userColumns.includes('email_verified')){
  db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0');
}
// muda toda vez que a senha é trocada — derruba sessões antigas (ex: de
// quem descobriu a senha antiga) sem precisar guardar lista de tokens
// contas criadas com o código de confirmação no ar: o app só libera depois
// de confirmar o e-mail (as antigas continuam entrando, com um aviso no perfil)
if(!userColumns.includes('email_verify_required')){
  db.exec('ALTER TABLE users ADD COLUMN email_verify_required INTEGER NOT NULL DEFAULT 0');
}
// tentativas erradas do código de 6 dígitos (passou de 5, tem que pedir outro)
const verifyColumns = db.prepare("PRAGMA table_info(email_verifications)").all().map(c => c.name);
if(!verifyColumns.includes('attempts')){
  db.exec('ALTER TABLE email_verifications ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
}
if(!userColumns.includes('session_version')){
  db.exec('ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0');
}

// versão da foto de perfil — entra na URL da foto (?v=) pra o navegador
// poder guardar a imagem em cache e mesmo assim pegar a nova quando ela muda
// biografia curta do perfil
if(!userColumns.includes('bio')){
  db.exec('ALTER TABLE users ADD COLUMN bio TEXT');
}

// os 4 discos favoritos do perfil (JSON com o resumo de cada um)
if(!userColumns.includes('favorites')){
  db.exec("ALTER TABLE users ADD COLUMN favorites TEXT NOT NULL DEFAULT '[]'");
}

if(!userColumns.includes('avatar_v')){
  db.exec('ALTER TABLE users ADD COLUMN avatar_v INTEGER NOT NULL DEFAULT 0');
}

// quando a pessoa aceitou os Termos de Uso e a Política de Privacidade
// (exigido pela App Store e pela Play Store pra apps com conteúdo de usuários)
if(!userColumns.includes('terms_accepted_at')){
  db.exec('ALTER TABLE users ADD COLUMN terms_accepted_at TEXT');
}

// assinatura MyK7+: até quando vale (ISO), 'lifetime' pra sem prazo, ou null
if(!userColumns.includes('premium_until')){
  db.exec('ALTER TABLE users ADD COLUMN premium_until TEXT');
}

// mensagens lidas/não lidas (as que já existiam contam como lidas)
const messageColumns = db.prepare("PRAGMA table_info(messages)").all().map(c => c.name);
if(!messageColumns.includes('read_at')){
  db.exec('ALTER TABLE messages ADD COLUMN read_at TEXT');
  db.exec("UPDATE messages SET read_at = datetime('now')");
}

// índices que faltavam pras consultas mais comuns (seguidores, notificações
// não lidas, mensagens recebidas)
db.exec(`
CREATE INDEX IF NOT EXISTS idx_follows_followee ON follows(followee_id);
CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_id, from_id);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id, read);
CREATE INDEX IF NOT EXISTS idx_comment_likes_comment ON comment_likes(comment_id);
CREATE INDEX IF NOT EXISTS idx_users_username_nocase ON users(username COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_users_email_nocase ON users(email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(to_id, read_at);
CREATE INDEX IF NOT EXISTS idx_follows_follower ON follows(follower_id);
`);

// bloqueios e denúncias
db.exec(`
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks(blocked_id);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS listen_later (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  item_type TEXT,
  item_title TEXT,
  item_artist TEXT,
  item_genre TEXT,
  item_year TEXT,
  item_preview_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, item_id)
);
`);

// MOMENTOS: foto + a música que estava tocando naquela hora. A foto fica em
// base64 como as outras e sai por URL com cache (/api/posts/:id/photo).
db.exec(`
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  photo TEXT NOT NULL,
  photo_w INTEGER,
  photo_h INTEGER,
  caption TEXT,
  item_id TEXT NOT NULL,
  item_type TEXT,
  item_title TEXT NOT NULL,
  item_artist TEXT,
  item_genre TEXT,
  item_year TEXT,
  item_preview_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id, id);

CREATE TABLE IF NOT EXISTS post_likes (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS post_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_post_comments_post ON post_comments(post_id, id);
`);

// notificação de curtida/comentário num momento aponta pro post
const notificationColumns = db.prepare("PRAGMA table_info(notifications)").all().map(c => c.name);
if(!notificationColumns.includes('post_id')){
  db.exec('ALTER TABLE notifications ADD COLUMN post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE');
}

// CIDADE, LOCALIZAÇÃO APROXIMADA E CONTATOS (todos opcionais)
// - geo_lat/geo_lng: arredondados a 0,1° (~10 km) já no aparelho; nunca o ponto exato
// - phone_hash/email_hash: SHA-256 de "tel:<últimos 9 dígitos>" / "mail:<e-mail>"
//   — é só com isso que os contatos de alguém são comparados
// - discoverable: 0 = ninguém me acha pelos contatos
// - contact_links: só os pares "fulano tem ciclano nos contatos" que deram
//   match; a agenda em si nunca é guardada
const userColumns2 = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
[
  ['city', 'TEXT'], ['geo_lat', 'REAL'], ['geo_lng', 'REAL'],
  ['phone_hash', 'TEXT'], ['email_hash', 'TEXT'], ['discoverable', 'INTEGER NOT NULL DEFAULT 1'],
].forEach(([name, type]) => {
  if(!userColumns2.includes(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${type}`);
});
db.exec(`
CREATE INDEX IF NOT EXISTS idx_users_phone_hash ON users(phone_hash);
CREATE INDEX IF NOT EXISTS idx_users_email_hash ON users(email_hash);
CREATE INDEX IF NOT EXISTS idx_users_geo ON users(geo_lat, geo_lng);
CREATE TABLE IF NOT EXISTS contact_links (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, contact_user_id)
);
CREATE INDEX IF NOT EXISTS idx_contact_links_contact ON contact_links(contact_user_id);
`);

// sessões encerradas antes de vencer (botão "sair"): o id do token fica
// aqui até a data em que ele venceria de qualquer jeito
db.exec(`
CREATE TABLE IF NOT EXISTS revoked_sessions (
  jti TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL -- em ms (Date.now())
);
CREATE TABLE IF NOT EXISTS app_migrations (
  name TEXT PRIMARY KEY,
  ran_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- aparelhos que recebem notificação no celular (token do Firebase)
CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens(user_id);
-- perfil privado: quem quer seguir manda um pedido e a dona do perfil aprova
CREATE TABLE IF NOT EXISTS follow_requests (
  requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (requester_id, target_id)
);
CREATE INDEX IF NOT EXISTS idx_follow_requests_target ON follow_requests(target_id);
`);

// is_private: só seguidores aprovados veem escutas, resenhas e momentos
// push_listens: avisar no celular quando quem eu sigo registra uma escuta
const userColumns3 = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
[
  ['is_private', 'INTEGER NOT NULL DEFAULT 0'], ['push_listens', 'INTEGER NOT NULL DEFAULT 1'],
].forEach(([name, type]) => {
  if(!userColumns3.includes(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${type}`);
});

// ajustes que rodam uma única vez no banco
function runOnce(name, fn){
  if(db.prepare('SELECT 1 FROM app_migrations WHERE name = ?').get(name)) return;
  db.transaction(() => {
    fn();
    db.prepare('INSERT INTO app_migrations (name) VALUES (?)').run(name);
  })();
}

// "me achar pelos contatos" passou a ser escolha da pessoa: antes vinha
// ligado pra todo mundo e dava pra descobrir o @ de alguém pelo e-mail.
// Quem já salvou o próprio telefone pediu pra ser achado, então continua.
runOnce('2026-11-11-discoverable-opt-in', () => {
  db.exec('UPDATE users SET discoverable = 0 WHERE phone_hash IS NULL');
});

// denúncia de pessoa guardava o nome de usuário; agora guarda o id (o nome
// pode mudar, e um nome só de números se confundia com o id de outra conta)
runOnce('2026-11-11-reports-user-id', () => {
  db.exec(`
    UPDATE reports SET target_id = (SELECT CAST(u.id AS TEXT) FROM users u WHERE u.username = reports.target_id COLLATE NOCASE)
    WHERE target_type = 'user' AND EXISTS (SELECT 1 FROM users u WHERE u.username = reports.target_id COLLATE NOCASE)
  `);
});

// "ouvindo agora" do Spotify saiu do app: os tokens guardados não servem
// mais pra nada e não devem ficar no banco
runOnce('2026-11-11-drop-spotify', () => {
  db.exec('DROP TABLE IF EXISTS spotify_tokens');
});

module.exports = db;
