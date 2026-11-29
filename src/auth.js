'use strict';
/*
 * Auth: Microsoft account flow (MSA -> Xbox Live -> XSTS -> Minecraft services
 * -> game profile) run entirely in the Electron MAIN process, so no CORS and
 * no client-secret exposure to the renderer. Tokens are cached on disk.
 * Also provides offline mode (legal for LAN/private play per Mojang EULA).
 */

const fs = require('fs');
const path = require('path');

// safeStorage есть только в main-процессе Electron (на Windows — DPAPI).
// При require вне Electron ('electron' вернёт строку-путь) получим undefined —
// тогда шифрование пропускается.
let safeStorage = null;
try { ({ safeStorage } = require('electron')); } catch { /* не в Electron */ }

const CLIENT_ID = 'e118ac46-24bb-4ba1-94c1-ee25aabc9302'; // official vanilla launcher client id
const AUTH_URL = `https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize?client_id=${CLIENT_ID}&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A1066&scope=XboxLive.signin%20offline_access`;
const TOKEN_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';
const XBL_URL = 'https://user.auth.xboxlive.com/user/authenticate';
const XSTS_URL = 'https://xsts.auth.xboxlive.com/xsts/authorize';
const MC_LOGIN_URL = 'https://api.minecraftservices.com/authentication/login_with_xbox';
const MC_PROFILE_URL = 'https://api.minecraftservices.com/minecraft/profile';

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data.error_description || data.message || `HTTP ${res.status}`);
    err.status = res.status; err.data = data; throw err;
  }
  return data;
}

class Auth {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'auth.json');
    // Профили: EPIC-сессия живёт отдельно от активного аккаунта — можно
    // переключаться на оффлайн-ники и обратно, не выходя из EPIC account.
    this.profilesFile = path.join(dir, 'profiles.json');
    // Настройки автовхода: пароль — только зашифрованным (safeStorage/DPAPI).
    this.autoLoginFile = path.join(dir, 'autologin.json');
  }

  /** Настройки автовхода: { enabled, username, password, serverAuth }. Пароль
   *  расшифровывается только в main-процессе; при недоступном safeStorage —
   *  fallback открытым текстом. */
  readAutoLogin() {
    const empty = { enabled: false, username: '', password: '', serverAuth: false };
    try {
      const d = JSON.parse(fs.readFileSync(this.autoLoginFile, 'utf8'));
      let password = '';
      if (d.passwordEnc) {
        if (safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable()) {
          try { password = safeStorage.decryptString(Buffer.from(d.passwordEnc, 'base64')); } catch {}
        }
      } else if (typeof d.password === 'string') {
        password = d.password;
      }
      return { enabled: !!d.enabled, username: d.username || '', password, serverAuth: !!d.serverAuth };
    } catch { return empty; }
  }

  writeAutoLogin(cfg) {
    const d = {
      enabled: !!cfg.enabled,
      username: String(cfg.username || ''),
      serverAuth: !!cfg.serverAuth,
    };
    if (cfg.password) {
      if (safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable()) {
        try {
          d.passwordEnc = safeStorage.encryptString(String(cfg.password)).toString('base64');
        } catch {
          d.password = String(cfg.password);
        }
      } else {
        d.password = String(cfg.password);
      }
    }
    fs.writeFileSync(this.autoLoginFile, JSON.stringify(d, null, 2));
  }

  load() {
    try {
      const a = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return this.decryptToken(a);
    } catch { return null; }
  }

  save(a) {
    fs.writeFileSync(this.file, JSON.stringify(this.encryptToken({ ...a }), null, 2));
    // Побочно ведём журнал профилей: EPIC-сессия + недавние оффлайн-ники.
    try {
      const p = this.loadProfiles();
      if (a.type === 'epic') p.epic = this.encryptToken({ ...a });
      if (a.type === 'offline') {
        p.nicks = [a.nick, ...p.nicks.filter(n => n.toLowerCase() !== String(a.nick).toLowerCase())].slice(0, 6);
      }
      fs.writeFileSync(this.profilesFile, JSON.stringify(p, null, 2));
    } catch (e) {
      console.warn('[auth] profiles save failed:', e.message);
    }
  }

  /** Профили: { epic: Account|null, nicks: string[] }. Ленивая миграция —
   *  если profiles.json ещё нет, а в auth.json лежит EPIC-аккаунт, берём его. */
  loadProfiles() {
    let p = { epic: null, nicks: [] };
    try { p = { ...p, ...JSON.parse(fs.readFileSync(this.profilesFile, 'utf8')) }; } catch {}
    if (p.epic) p.epic = this.decryptToken(p.epic);
    if (!p.epic) {
      const active = this.load();
      if (active && active.type === 'epic') {
        p.epic = active;
        try {
          fs.writeFileSync(this.profilesFile, JSON.stringify({ epic: this.encryptToken({ ...active }), nicks: p.nicks }, null, 2));
        } catch {}
      }
    }
    return p;
  }

  /** EPIC-сессия (даже если активен оффлайн-профиль). */
  getEpicAccount() {
    const p = this.loadProfiles();
    if (p.epic && p.epic.type === 'epic' && p.epic.token) return p.epic;
    return null;
  }

  /** Список профилей для переключателя: EPIC (если есть) + оффлайн-ники. */
  listProfiles() {
    const p = this.loadProfiles();
    const active = this.load();
    const profiles = [];
    if (p.epic) profiles.push({ type: 'epic', nick: p.epic.nick, isAdmin: p.epic.isAdmin === true });
    for (const n of p.nicks) {
      if (profiles.some(x => x.nick.toLowerCase() === String(n).toLowerCase())) continue;
      profiles.push({ type: 'offline', nick: n });
    }
    if (active && !profiles.some(x => x.nick.toLowerCase() === String(active.nick).toLowerCase())) {
      profiles.push({ type: active.type, nick: active.nick, isAdmin: active.isAdmin === true });
    }
    return { profiles, activeNick: active ? active.nick : null };
  }

  /** Переключить активный профиль по нику (EPIC — активирует сохранённую сессию). */
  switchTo(nick) {
    const target = String(nick || '').trim();
    if (!target) throw new Error('Укажите ник профиля');
    const epic = this.getEpicAccount();
    if (epic && epic.nick.toLowerCase() === target.toLowerCase()) {
      this.save(epic);
      return epic;
    }
    return this.offline(target);
  }

  clear() {
    try { fs.unlinkSync(this.file); } catch {}
    try { fs.unlinkSync(this.profilesFile); } catch {}
  }

  /** EPIC-токен хранится ТОЛЬКО зашифрованным (safeStorage/DPAPI на Windows). */
  encryptToken(a) {
    if (!a || a.type !== 'epic' || !a.token) return a;
    if (safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable()) {
      try {
        const { token, ...rest } = a;
        return { ...rest, tokenEnc: safeStorage.encryptString(token).toString('base64') };
      } catch (e) {
        console.warn('[auth] safeStorage encrypt failed:', e.message);
        return a;
      }
    }
    console.warn('[auth] safeStorage недоступен — токен сохранён открытым текстом (fallback)');
    return a;
  }

  decryptToken(a) {
    if (!a || !a.tokenEnc) return a;
    const { tokenEnc, ...rest } = a;
    if (!(safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable())) {
      return { ...rest, token: null };
    }
    try {
      return { ...rest, token: safeStorage.decryptString(Buffer.from(tokenEnc, 'base64')) };
    } catch (e) {
      console.warn('[auth] safeStorage decrypt failed:', e.message);
      return { ...rest, token: null };
    }
  }

  /** Offline profile. */
  offline(nick) {
    const a = { type: 'offline', nick, uuid: offlineUuid(nick), token: 'act_' + offlineUuid(nick).replace(/-/g, '') };
    this.save(a);
    return a;
  }

  startUrl() { return AUTH_URL; }

  /** Exchange auth code captured from the popup redirect. */
  async completeWithCode(code) {
    const tok = await jsonFetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: CLIENT_ID, grant_type: 'authorization_code',
        code, redirect_uri: 'http://localhost:1066', scope: 'XboxLive.signin offline_access' }).toString(),
    });

    const xbl = await jsonFetch(XBL_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-xs-signature': 'x' },
      body: JSON.stringify({ Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${tok.access_token}` },
                             DependencyTitles: [], RsftIdentifier: 'UserAuthAttributeBase' }),
    });

    const xsts = await jsonFetch(XSTS_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-xs-signature': `x${xbl.IssueInstant}` },
      body: JSON.stringify({ Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.Token] },
                             DependencyTitles: [], EndPoint: 'https://minecraft.services' }),
    }).catch(e => {
      if (e.data && e.data.XErr === 2148916233) throw new Error('Аккаунт Майкрософт без игровой учётки Minecraft.');
      if (e.data && e.data.XErr === 2148916238) throw new Error('Учётка несовершеннолетняя — нужен родительский профиль.');
      throw e;
    });

    const mc = await jsonFetch(MC_LOGIN_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityToken: `XBL3.0 x=${xbl.Uhs};${xsts.Token}`, userType: 'Xbox' }),
    });

    const prof = await jsonFetch(MC_PROFILE_URL, { headers: { Authorization: `Bearer ${mc.access_token}` } });

    const a = {
      type: 'microsoft', nick: prof.name,
      uuid: prof.id.replace(/(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})/, '$1-$2-$3-$4-$5'),
      token: mc.access_token, refresh: mc.refresh_token, expires: Date.now() + mc.expires_in * 1000,
      skins: prof.skins || [], capes: prof.capes || [],
    };
    this.save(a);
    return a;
  }

  async ensureValid() {
    const a = this.load();
    if (!a || a.type !== 'microsoft') return a;
    if (a.token && a.expires > Date.now() + 60_000) return a;
    try {
      const tok = await jsonFetch(TOKEN_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: CLIENT_ID, grant_type: 'refresh_token',
          refresh_token: a.refresh, scope: 'XboxLive.signin offline_access' }).toString(),
      });
      return await this.completeWithRefreshedMsa(tok.access_token);
    } catch (e) {
      console.warn('[auth] refresh failed:', e.message);
      return a;
    }
  }

  async completeWithRefreshedMsa(msaToken) {
    const xbl = await jsonFetch(XBL_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-xs-signature': 'x' },
      body: JSON.stringify({ Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${msaToken}` },
                             DependencyTitles: [], RsftIdentifier: 'UserAuthAttributeBase' }),
    });
    const xsts = await jsonFetch(XSTS_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-xs-signature': `x${xbl.IssueInstant}` },
      body: JSON.stringify({ Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.Token] },
                             DependencyTitles: [], EndPoint: 'https://minecraft.services' }),
    });
    const mc = await jsonFetch(MC_LOGIN_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityToken: `XBL3.0 x=${xbl.Uhs};${xsts.Token}`, userType: 'Xbox' }),
    });
    const prof = await jsonFetch(MC_PROFILE_URL, { headers: { Authorization: `Bearer ${mc.access_token}` } });
    const old = this.load() || {};
    const a = {
      ...old, type: 'microsoft', nick: prof.name,
      uuid: prof.id.replace(/(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})/, '$1-$2-$3-$4-$5'),
      token: mc.access_token, refresh: mc.refresh_token, expires: Date.now() + mc.expires_in * 1000,
      skins: prof.skins || [], capes: prof.capes || [],
    };
    this.save(a);
    return a;
  }
}

/** Deterministic UUID from nickname (same scheme as vanilla offline mode). */
function offlineUuid(nick) {
  const crypto = require('crypto');
  const h = crypto.createHash('md5').update(`OfflinePlayer:${nick}`).digest();
  h[6] = (h[6] & 0x0f) | 0x30; h[8] = (h[8] & 0x3f) | 0x80;
  const s = [...h].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${s.slice(0,8)}-${s.slice(8,12)}-${s.slice(12,16)}-${s.slice(16,20)}-${s.slice(20)}`;
}

module.exports = { Auth, offlineUuid };
