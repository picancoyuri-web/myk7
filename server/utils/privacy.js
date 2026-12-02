const db = require('../db');

// perfil privado: o conteúdo (escutas, resenhas, momentos) só aparece pra
// própria pessoa e pra quem ela aprovou como seguidor
function canSeeContent(viewerId, owner){
  if(!owner) return false;
  if(!owner.is_private) return true;
  if(!viewerId) return false;
  if(viewerId === owner.id) return true;
  return !!db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?').get(viewerId, owner.id);
}

// trecho de SQL que deixa passar só conteúdo visível pra @me
// (usa o parâmetro nomeado @me e a coluna com o id da dona do conteúdo)
function visibleSql(column){
  return `(${column} = @me
    OR NOT EXISTS (SELECT 1 FROM users pu WHERE pu.id = ${column} AND pu.is_private = 1)
    OR EXISTS (SELECT 1 FROM follows pf WHERE pf.follower_id = @me AND pf.followee_id = ${column}))`;
}

// ids de perfis privados que viewerId não pode ver
function hiddenPrivateIds(viewerId){
  return new Set(db.prepare(`
    SELECT id FROM users WHERE is_private = 1 AND id != @me
      AND id NOT IN (SELECT followee_id FROM follows WHERE follower_id = @me)
  `).all({ me: viewerId || 0 }).map(r => r.id));
}

module.exports = { canSeeContent, visibleSql, hiddenPrivateIds };
