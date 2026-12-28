// Accounts, sign-in sessions and API tokens. Zero dependencies.
//
// - Passwords: scrypt (N=2^15, r=8, p=1) with a per-user salt; compared in constant time.
// - Sessions: 256-bit random tokens in an HttpOnly cookie. Only a SHA-256 of the token is stored,
//   so a leaked auth.json cannot be replayed. Each session carries its own CSRF token and
//   expires after an idle period and an absolute lifetime.
// - API tokens (for an ERP or scripts): "wmp_" + 256 random bits, shown once, stored hashed,
//   scoped read or read-write, revocable.
// - Accounts can only be created by an admin. The first admin is created at first boot.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ModelError } from '../public/shared/model.js';

const USER_RE = /^[a-z0-9._-]{3,32}$/;
const ROLES = ['admin', 'worker'];
const SCOPES = ['read', 'read-write'];
const MIN_PASSWORD = 10;
const COMMON = new Set(['password', 'password1', 'password123', '1234567890', '12345678910', 'qwertyuiop', 'warehouse', 'warehouse1', 'administrator', 'letmein123', 'welcome123', 'iloveyou12']);
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const now = () => Date.now();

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

const publicUser = (u) => ({
  id: u.id, username: u.username, name: u.name, role: u.role, demo: Boolean(u.demo),
  mustChangePassword: Boolean(u.mustChangePassword), createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null,
});
const publicToken = (t) => ({ id: t.id, name: t.name, scope: t.scope, prefix: t.prefix, createdAt: t.createdAt, createdBy: t.createdBy, lastUsedAt: t.lastUsedAt || null });

export function openAuth(file, { idleHours = 12, maxDays = 7 } = {}) {
  let data = { users: [], sessions: [], tokens: [] };
  if (fs.existsSync(file)) data = { users: [], sessions: [], tokens: [], ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  const IDLE = idleHours * 3600e3;
  const MAX = maxDays * 864e5;

  let saveTimer = null;
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  // last-seen times change on every request: write those lazily
  const saveSoon = () => { if (!saveTimer) saveTimer = setTimeout(save, 5000).unref?.() ?? null; };

  const prune = () => {
    const t = now();
    data.sessions = data.sessions.filter((s) => s.expires > t && t - s.lastSeen < IDLE && data.users.some((u) => u.id === s.userId));
  };
  const findUser = (id) => {
    const u = data.users.find((x) => x.id === id);
    if (!u) throw new ModelError('User not found', 404, 'not_found');
    return u;
  };
  const adminCount = () => data.users.filter((u) => u.role === 'admin').length;
  const guardDemo = (u, what) => { if (u.demo) throw new ModelError(`Demo accounts can't be ${what}`, 403, 'demo_protected'); };

  const newSession = (user, meta = {}) => {
    const token = randomToken();
    prune();
    const t = now();
    data.sessions.push({ id: sha256(token), userId: user.id, csrf: randomToken(24), createdAt: t, lastSeen: t, expires: t + MAX, ip: meta.ip || '', ua: String(meta.ua || '').slice(0, 160) });
    return token;
  };

  return {
    get userCount() { return data.users.length; },
    sessionMaxAgeSeconds: Math.floor(MAX / 1000),

    /* ---------------- accounts ---------------- */
    listUsers: () => data.users.map(publicUser),

    createUser({ username, name, password, role = 'worker', mustChangePassword = true, demo = false }) {
      const uname = String(username || '').trim().toLowerCase();
      if (!USER_RE.test(uname)) throw new ModelError('Username: 3 to 32 characters (letters, digits, . _ -)', 400, 'bad_username');
      if (data.users.some((u) => u.username === uname)) throw new ModelError(`User ${uname} already exists`, 409, 'conflict');
      if (!ROLES.includes(role)) throw new ModelError('role must be admin or worker', 400, 'bad_role');
      checkPasswordPolicy(password, uname);
      const user = {
        id: `us_${crypto.randomBytes(8).toString('hex')}`, username: uname, name: String(name || uname).trim().slice(0, 80) || uname,
        role, ...hashPassword(password), mustChangePassword: Boolean(mustChangePassword), demo: Boolean(demo), createdAt: new Date().toISOString(),
      };
      data.users.push(user);
      save();
      return publicUser(user);
    },

    updateUser(id, input = {}) {
      const user = findUser(id);
      if (input.role !== undefined && input.role !== user.role) {
        guardDemo(user, 'changed');
        if (!ROLES.includes(input.role)) throw new ModelError('role must be admin or worker', 400, 'bad_role');
        if (user.role === 'admin' && adminCount() === 1) throw new ModelError('There must be at least one admin', 400, 'last_admin');
        user.role = input.role;
      }
      if (input.name !== undefined) user.name = String(input.name).trim().slice(0, 80) || user.username;
      if (input.password) {
        guardDemo(user, 'changed');
        checkPasswordPolicy(input.password, user.username);
        Object.assign(user, hashPassword(input.password));
        user.mustChangePassword = input.mustChangePassword !== false; // an admin reset forces a change at next sign-in
        data.sessions = data.sessions.filter((s) => s.userId !== id); // and signs them out everywhere
      }
      save();
      return publicUser(user);
    },

    deleteUser(id, actorUserId) {
      const user = findUser(id);
      if (id === actorUserId) throw new ModelError("You can't delete your own account", 400, 'self_delete');
      guardDemo(user, 'deleted');
      if (user.role === 'admin' && adminCount() === 1) throw new ModelError('There must be at least one admin', 400, 'last_admin');
      data.users = data.users.filter((u) => u !== user);
      data.sessions = data.sessions.filter((s) => s.userId !== id);
      data.tokens = data.tokens.filter((t) => t.createdById !== id);
      save();
      return { deleted: id };
    },

    /** Removes accounts that are not demo accounts (demo reset). */
    removeNonDemoUsers() {
      const keep = new Set(data.users.filter((u) => u.demo).map((u) => u.id));
      data.users = data.users.filter((u) => keep.has(u.id));
      data.sessions = data.sessions.filter((s) => keep.has(s.userId));
      data.tokens = [];
      save();
    },

    /* ---------------- sign-in ---------------- */
    /** Checks a password; returns { token, csrf, user } for a fresh session, or throws. */
    login(username, password, meta = {}) {
      const uname = String(username || '').trim().toLowerCase();
      const user = data.users.find((u) => u.username === uname);
      const ok = user ? verifyPassword(user, password) : (verifyPassword(DUMMY, password), false);
      if (!ok) throw new ModelError('Wrong username or password', 401, 'bad_credentials');
      user.lastLoginAt = new Date().toISOString();
      const token = newSession(user, meta); // always a new token: no session fixation
      save();
      const s = data.sessions[data.sessions.length - 1];
      return { token, csrf: s.csrf, user: publicUser(user) };
    },

    /** Changes the signed-in user's password; ends their other sessions and rotates this one. */
    changeOwnPassword(session, current, next, meta = {}) {
      const user = findUser(session.user.id);
      guardDemo(user, 'changed');
      if (!verifyPassword(user, current)) throw new ModelError('Your current password is wrong', 400, 'bad_credentials');
      if (current === next) throw new ModelError('Choose a password different from the current one', 400, 'weak_password');
      checkPasswordPolicy(next, user.username);
      Object.assign(user, hashPassword(next));
      user.mustChangePassword = false;
      data.sessions = data.sessions.filter((s) => s.userId !== user.id);
      const token = newSession(user, meta);
      save();
      const s = data.sessions[data.sessions.length - 1];
      return { token, csrf: s.csrf, user: publicUser(user) };
    },

    logout(token) {
      if (!token) return;
      const id = sha256(token);
      const before = data.sessions.length;
      data.sessions = data.sessions.filter((s) => s.id !== id);
      if (before !== data.sessions.length) save();
    },

    /** The session for a cookie token, or null. Slides the idle timeout. */
    session(token) {
      if (!token) return null;
      const id = sha256(token);
      const s = data.sessions.find((x) => x.id === id);
      const t = now();
      if (!s || s.expires <= t || t - s.lastSeen >= IDLE) return null;
      const user = data.users.find((u) => u.id === s.userId);
      if (!user) return null;
      if (t - s.lastSeen > 60e3) { s.lastSeen = t; saveSoon(); }
      return { kind: 'session', sessionId: s.id, csrf: s.csrf, user: publicUser(user) };
    },

    /* ---------------- API tokens ---------------- */
    listTokens: () => data.tokens.map(publicToken),

    createToken({ name, scope = 'read' }, creator) {
      const label = String(name || '').trim().slice(0, 60);
      if (!label) throw new ModelError('Give the token a name, such as "ERP"', 400, 'bad_name');
      if (!SCOPES.includes(scope)) throw new ModelError('scope must be read or read-write', 400, 'bad_scope');
      const secret = `wmp_${randomToken(32)}`;
      const t = { id: `tk_${crypto.randomBytes(6).toString('hex')}`, name: label, scope, prefix: secret.slice(0, 10), hash: sha256(secret), createdAt: new Date().toISOString(), createdBy: creator.username, createdById: creator.id };
      data.tokens.push(t);
      save();
      return { ...publicToken(t), token: secret }; // the only time the secret is shown
    },

    revokeToken(id) {
      const before = data.tokens.length;
      data.tokens = data.tokens.filter((t) => t.id !== id);
      if (before === data.tokens.length) throw new ModelError('Token not found', 404, 'not_found');
      save();
      return { deleted: id };
    },

    /** The API token for a bearer secret, or null. */
    token(secret) {
      if (!secret || !secret.startsWith('wmp_')) return null;
      const h = sha256(secret);
      const t = data.tokens.find((x) => x.hash === h);
      if (!t) return null;
      if (!t.lastUsedAt || now() - Date.parse(t.lastUsedAt) > 60e3) { t.lastUsedAt = new Date().toISOString(); saveSoon(); }
      return { kind: 'token', tokenId: t.id, scope: t.scope, user: { id: t.id, username: `token:${t.name}`, role: 'integration' } };
    },

    flush: () => { if (saveTimer) save(); },
  };
}

export const generatePassword = () => `${randomToken(9)}-${randomToken(9)}`;
