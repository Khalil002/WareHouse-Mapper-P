// Sign-in page: password sign-in, the forced password change after an admin reset, and
// (in demo mode) one-tap demo accounts.
const loginForm = document.getElementById('login-form');
const changeForm = document.getElementById('change-form');
let csrf = '';

function showError(id, msg) {
  const el = document.getElementById(id);
  el.textContent = msg;
  el.hidden = !msg;
}

async function post(path, body) {
  const res = await fetch(`api/v1/auth/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(csrf ? { 'x-csrf-token': csrf } : {}) },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  if (data.csrfToken) csrf = data.csrfToken;
  return data;
}

function showChange() {
  loginForm.hidden = true;
  changeForm.hidden = false;
  document.getElementById('demo-box').hidden = true;
  changeForm.current.focus();
}

function renderDemo(demo) {
  if (!demo?.accounts?.length) return;
  const box = document.getElementById('demo-box');
  const list = document.getElementById('demo-accounts');
  list.replaceChildren(...demo.accounts.map((a) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'demo-account';
    const role = document.createElement('b');
    role.textContent = a.role === 'admin' ? 'Admin' : 'Worker';
    const cred = document.createElement('span');
    cred.textContent = `${a.username} · ${a.password}`;
    b.append(role, cred);
    b.addEventListener('click', () => {
      loginForm.username.value = a.username;
      loginForm.password.value = a.password;
      loginForm.requestSubmit();
    });
    return b;
  }));
  box.hidden = false;
}

async function init() {
  try {
    const st = await fetch('api/v1/auth/status', { cache: 'no-store' }).then((r) => r.json());
    csrf = st.csrfToken || '';
    if (st.user && !st.user.mustChangePassword) { location.replace('./'); return; }
    if (st.user?.mustChangePassword) { showChange(); return; }
    renderDemo(st.demo);
  } catch {
    showError('login-error', 'Could not reach the server. Check that it is running.');
  }
  loginForm.username.focus();
}

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('login-error', '');
  const username = loginForm.username.value.trim();
  const password = loginForm.password.value;
  if (!username || !password) return showError('login-error', 'Enter your username and password.');
  const btn = loginForm.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    const { user } = await post('login', { username, password });
    if (user.mustChangePassword) {
      changeForm.current.value = password;
      showChange();
      changeForm.password.focus();
    } else {
      location.replace('./');
    }
  } catch (ex) {
    showError('login-error', ex.message);
    loginForm.password.select();
  } finally {
    btn.disabled = false;
  }
});

changeForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('change-error', '');
  if (changeForm.password.value !== changeForm.confirm.value) return showError('change-error', 'The new passwords don\u2019t match.');
  const btn = changeForm.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    await post('password', { current: changeForm.current.value, password: changeForm.password.value });
    location.replace('./');
  } catch (ex) {
    showError('change-error', ex.message);
  } finally {
    btn.disabled = false;
  }
});

init();
