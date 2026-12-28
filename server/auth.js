// Accounts, sign-in sessions and API tokens, stored in PostgreSQL.
//
// - Passwords: scrypt (N=2^15, r=8, p=1) with a per-user salt; compared in constant time.
// - Sessions: 256-bit random tokens in an HttpOnly cookie. Only a SHA-256 of the token is stored,
//   so a leaked database cannot be replayed. Each session carries its own CSRF token and
//   expires after an idle period and an absolute lifetime.
// - API tokens (for an ERP or scripts): "wmp_" + 256 random bits, shown once, stored hashed,
//   scoped read or read-write, revocable.
// - Accounts can only be created by an admin. The first admin is created at first boot.
import crypto from 'node:crypto';
import { ModelError } from '../public/shared/model.js';
import { transaction } from './pg.js';

const USER_RE = /^[a-z0-9._-]{3,32}$/;
const ROLES = ['admin', 'worker'];
const SCOPES = ['read', 'read-write'];
const MIN_PASSWORD = 10;
const COMMON = new Set(['password', 'password1', 'password123', '1234567890', '12345678910', 'qwertyuiop', 'warehouse', 'warehouse1', 'administrator', 'letmein123', 'welcome123', 'iloveyou12']);
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(password), salt, 64, SCRYPT).toString('hex') };
}
function verifyPassword(user, password) {
  const { hash } = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'));
}
// Used when the username does not exist, so a failed sign-in takes the same time either way.
const DUMMY = hashPassword('not-a-real-password');

export function checkPasswordPolicy(password, username = '') {
  const p = String(password || '');
  if (p.length < MIN_PASSWORD) throw new ModelError(`Password must be at least ${MIN_PASSWORD} characters`, 400, 'weak_password');
  if (p.length > 200) throw new ModelError('Password is too long (max 200 characters)', 400, 'weak_password');
  if (COMMON.has(p.toLowerCase())) throw new ModelError('That password is too common', 400, 'weak_password');
  if (username && p.toLowerCase().includes(username.toLowerCase())) throw new ModelError('The password must not contain the username', 400, 'weak_password');
  if (new Set(p).size < 4) throw new ModelError('The password needs more variety', 400, 'weak_password');
}

const iso = (d) => (d ? d.toISOString() : null);
const publicUser = (u) => ({
  id: u.id, username: u.username, name: u.name, role: u.role, demo: u.demo,
  mustChangePassword: u.must_change_password, createdAt: iso(u.created_at), lastLoginAt: iso(u.last_login_at),
});
const publicToken = (t) => ({ id: t.id, name: t.name, scope: t.scope, prefix: t.prefix, createdAt: iso(t.created_at), createdBy: t.created_by, lastUsedAt: iso(t.last_used_at) });

export function openAuth(pool, { idleHours = 12, maxDays = 7 } = {}) {
  const IDLE = idleHours * 3600e3;
  const MAX = maxDays * 864e5;

  /** Loads a user and locks the row until the transaction ends. */
  const lockUser = async (c, id) => {
    const u = (await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!u) throw new ModelError('User not found', 404, 'not_found');
    return u;
  };
  // Locks every admin first, so two requests at once can't remove the last two admins.
  const lockAdmins = async (c) => (await c.query("SELECT id FROM users WHERE role = 'admin' ORDER BY id FOR UPDATE")).rowCount;
  const guardDemo = (u, what) => { if (u.demo) throw new ModelError(`Demo accounts can't be ${what}`, 403, 'demo_protected'); };
  const guardLastAdmin = (u, admins) => { if (u.role === 'admin' && admins === 1) throw new ModelError('There must be at least one admin', 400, 'last_admin'); };

  /** Starts a session (always a new token: no session fixation) and clears out expired ones. */
  const newSession = async (c, user, meta = {}) => {
    const token = randomToken();
    const csrf = randomToken(24);
    const t = Date.now();
    await c.query('DELETE FROM sessions WHERE expires_at <= $1 OR last_seen <= $2', [new Date(t), new Date(t - IDLE)]);
    await c.query(
      'INSERT INTO sessions (token_hash, user_id, csrf, created_at, last_seen, expires_at, ip, user_agent) VALUES ($1, $2, $3, $4, $4, $5, $6, $7)',
      [sha256(token), user.id, csrf, new Date(t), new Date(t + MAX), meta.ip || '', String(meta.ua || '').slice(0, 160)],
    );
    return { token, csrf, user: publicUser(user) };
  };

  return {
    sessionMaxAgeSeconds: Math.floor(MAX / 1000),
    userCount: async () => (await pool.query('SELECT count(*) AS n FROM users')).rows[0].n,

    /* ---------------- accounts ---------------- */
    listUsers: async () => (await pool.query('SELECT * FROM users ORDER BY ord')).rows.map(publicUser),

    async createUser({ username, name, password, role = 'worker', mustChangePassword = true, demo = false }) {
      const uname = String(username || '').trim().toLowerCase();
      if (!USER_RE.test(uname)) throw new ModelError('Username: 3 to 32 characters (letters, digits, . _ -)', 400, 'bad_username');
      if (!ROLES.includes(role)) throw new ModelError('role must be admin or worker', 400, 'bad_role');
      checkPasswordPolicy(password, uname);
      const { salt, hash } = hashPassword(password);
      const { rows } = await pool.query(
        `INSERT INTO users (id, username, name, role, salt, hash, must_change_password, demo)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (username) DO NOTHING RETURNING *`,
        [`us_${crypto.randomBytes(8).toString('hex')}`, uname, String(name || uname).trim().slice(0, 80) || uname, role, salt, hash, Boolean(mustChangePassword), Boolean(demo)],
      );
      if (!rows.length) throw new ModelError(`User ${uname} already exists`, 409, 'conflict');
      return publicUser(rows[0]);
    },

    updateUser: (id, input = {}) => transaction(pool, async (c) => {
      const admins = await lockAdmins(c);
      const user = await lockUser(c, id);
      if (input.role !== undefined && input.role !== user.role) {
        guardDemo(user, 'changed');
        if (!ROLES.includes(input.role)) throw new ModelError('role must be admin or worker', 400, 'bad_role');
        guardLastAdmin(user, admins);
        user.role = input.role;
      }
      if (input.name !== undefined) user.name = String(input.name).trim().slice(0, 80) || user.username;
      if (input.password) {
        guardDemo(user, 'changed');
        checkPasswordPolicy(input.password, user.username);
        Object.assign(user, hashPassword(input.password));
        user.must_change_password = input.mustChangePassword !== false; // an admin reset forces a change at next sign-in
        await c.query('DELETE FROM sessions WHERE user_id = $1', [id]); // and signs them out everywhere
      }
      await c.query('UPDATE users SET role = $2, name = $3, salt = $4, hash = $5, must_change_password = $6 WHERE id = $1', [id, user.role, user.name, user.salt, user.hash, user.must_change_password]);
      return publicUser(user);
    }),

    /** Their sessions and API tokens go with them. */
    deleteUser: (id, actorUserId) => transaction(pool, async (c) => {
      const admins = await lockAdmins(c);
      const user = await lockUser(c, id);
      if (id === actorUserId) throw new ModelError("You can't delete your own account", 400, 'self_delete');
      guardDemo(user, 'deleted');
      guardLastAdmin(user, admins);
      await c.query('DELETE FROM users WHERE id = $1', [id]);
      return { deleted: id };
    }),

    /** Removes accounts that are not demo accounts, and every API token (demo reset). */
    removeNonDemoUsers: () => transaction(pool, async (c) => {
      await c.query('DELETE FROM users WHERE NOT demo');
      await c.query('DELETE FROM api_tokens');
    }),

    /* ---------------- sign-in ---------------- */
    /** Checks the password and starts a session, or throws. */
    async login(username, password, meta = {}) {
      const uname = String(username || '').trim().toLowerCase();
      const user = USER_RE.test(uname) ? (await pool.query('SELECT * FROM users WHERE username = $1', [uname])).rows[0] : null;
      const ok = user ? verifyPassword(user, password) : (verifyPassword(DUMMY, password), false);
      if (!ok) throw new ModelError('Wrong username or password', 401, 'bad_credentials');
      return transaction(pool, async (c) => {
        // The hash is checked again in case the password was changed or the account deleted meanwhile.
        const { rows } = await c.query('UPDATE users SET last_login_at = now() WHERE id = $1 AND hash = $2 RETURNING *', [user.id, user.hash]);
        if (!rows.length) throw new ModelError('Wrong username or password', 401, 'bad_credentials');
        return newSession(c, rows[0], meta);
      });
    },

    /** Changes the signed-in user's password; ends their other sessions and rotates this one. */
    changeOwnPassword: (session, current, next, meta = {}) => transaction(pool, async (c) => {
      const user = await lockUser(c, session.user.id);
      guardDemo(user, 'changed');
      if (!verifyPassword(user, current)) throw new ModelError('Your current password is wrong', 400, 'bad_credentials');
      if (current === next) throw new ModelError('Choose a password different from the current one', 400, 'weak_password');
      checkPasswordPolicy(next, user.username);
      Object.assign(user, hashPassword(next), { must_change_password: false });
      await c.query('UPDATE users SET salt = $2, hash = $3, must_change_password = false WHERE id = $1', [user.id, user.salt, user.hash]);
      await c.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
      return newSession(c, user, meta);
    }),

    async logout(token) {
      if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
    },

    /** The session for a cookie token, or null. Slides the idle timeout. */
    async session(token) {
      if (!token) return null;
      const id = sha256(token);
      const t = Date.now();
      const s = (await pool.query(
        'SELECT u.*, s.csrf, s.last_seen FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > $2 AND s.last_seen > $3',
        [id, new Date(t), new Date(t - IDLE)],
      )).rows[0];
      if (!s) return null;
      if (t - s.last_seen > 60e3) await pool.query('UPDATE sessions SET last_seen = $2 WHERE token_hash = $1', [id, new Date(t)]);
      return { kind: 'session', sessionId: id, csrf: s.csrf, user: publicUser(s) };
    },

    /* ---------------- API tokens ---------------- */
    listTokens: async () => (await pool.query('SELECT * FROM api_tokens ORDER BY ord')).rows.map(publicToken),

    async createToken({ name, scope = 'read' }, creator) {
      const label = String(name || '').trim().slice(0, 60);
      if (!label) throw new ModelError('Give the token a name, such as "ERP"', 400, 'bad_name');
      if (!SCOPES.includes(scope)) throw new ModelError('scope must be read or read-write', 400, 'bad_scope');
      const secret = `wmp_${randomToken(32)}`;
      const { rows } = await pool.query(
        'INSERT INTO api_tokens (id, name, scope, prefix, token_hash, created_by, created_by_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
        [`tk_${crypto.randomBytes(6).toString('hex')}`, label, scope, secret.slice(0, 10), sha256(secret), creator.username, creator.id],
      );
      return { ...publicToken(rows[0]), token: secret }; // the only time the secret is shown
    },

    async revokeToken(id) {
      const r = await pool.query('DELETE FROM api_tokens WHERE id = $1', [id]);
      if (!r.rowCount) throw new ModelError('Token not found', 404, 'not_found');
      return { deleted: id };
    },

    /** The API token for a bearer secret, or null. */
    async token(secret) {
      if (!secret || !secret.startsWith('wmp_')) return null;
      const t = (await pool.query('SELECT * FROM api_tokens WHERE token_hash = $1', [sha256(secret)])).rows[0];
      if (!t) return null;
      if (!t.last_used_at || Date.now() - t.last_used_at > 60e3) await pool.query('UPDATE api_tokens SET last_used_at = now() WHERE id = $1', [t.id]);
      return { kind: 'token', tokenId: t.id, scope: t.scope, user: { id: t.id, username: `token:${t.name}`, role: 'integration' } };
    },
  };
}

export const generatePassword = () => `${randomToken(9)}-${randomToken(9)}`;
