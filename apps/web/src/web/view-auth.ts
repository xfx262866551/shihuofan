import { BRAND_NAME } from './brand.js';
import { esc } from './format.js';
import { icon, spinner } from './icons.js';
import { state } from './store.js';
import type { Role } from './types.js';

export const roleNames: Record<Role, string> = { admin: '管理员', operator: '选品运营', viewer: '只读成员' };
export const rolePill = (role: Role) => `<span class="role-pill">${roleNames[role]}</span>`;

export const usernameField = (setup = false, login = false) => `
  <label class="field"><span class="field-label">用户名</span>
    <span class="input-wrap">${icon('member')}<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required
      ${login ? 'placeholder="请输入用户名"' : 'minlength="3" maxlength="32" placeholder="3 至 32 个字符"'} ${setup ? 'value="admin"' : ''}></span></label>`;
export const displayNameField = `<label class="field"><span class="field-label">显示名称</span>
  <span class="input-wrap">${icon('members')}<input name="displayName" required autocomplete="off" placeholder="同事看到的名字"></span></label>`;
export const passwordField = (name: string, label: string, current = false) => `
  <label class="field"><span class="field-label">${label}</span>
    <span class="input-wrap">${icon('lock')}<input name="${name}" type="password" required
      ${current ? 'autocomplete="current-password" placeholder="请输入密码"' : 'minlength="8" autocomplete="new-password" placeholder="至少 8 个字符"'}></span></label>`;
export const formError = '<p class="error-box" role="alert" hidden></p>';

export function renderAuth(): string {
  const auth = state.auth;
  const setup = auth && !auth.initialized;
  const title = !auth ? (state.lastError ? '暂时无法连接工作台' : '正在连接工作台') :
    setup ? '创建管理员账号' : '登录' + BRAND_NAME;
  document.title = !auth || setup ? title + ' · ' + BRAND_NAME : title;
  return `<main class="auth-screen"><div class="auth-split">
    <aside class="auth-showcase" aria-hidden="true">
      <img class="auth-hero-img" src="./assets/sail-voyage.webp" alt="" decoding="async" />
      <div class="auth-showcase-inner">
        <div class="auth-brand"><span class="brand-mark">${icon('studio')}</span><div><b>${esc(BRAND_NAME)}</b><span>东南亚选品工作台</span></div></div>
        <div class="auth-editorial">
          <p class="auth-kicker">找热卖商品 · 比货源 · 算利润</p>
          <p class="auth-lead">从东南亚热卖榜挑出好货，算清采购价、运费和平台扣费，再决定卖哪款。</p>
        </div>
      </div>
    </aside>
    <section class="auth-panel">
      <div class="auth-panel-inner">
        <p class="auth-eyebrow">${setup ? '首次使用' : '团队成员入口'}</p>
        <h1>${esc(title)}</h1>
        ${!auth ? state.lastError ? `<p class="page-sub" role="alert">${esc(state.lastError)}</p>
          <div class="auth-retry"><button class="btn btn-primary" data-action="reconnect">重试连接</button>
          <button class="btn btn-ghost" data-action="open-connection">连接设置</button></div>` : `<div class="auth-loading" role="status">${spinner()}<span>正在检查连接…</span></div>` :
          `<p class="page-sub">${setup ? '创建后即可邀请同事，一起管理选品和上架资料。' : '请使用管理员分配的账号登录。'}</p>
          <form data-form="${setup ? 'setup' : 'login'}" class="auth-form" novalidate>
            ${usernameField(!!setup, !setup)}${setup ? displayNameField : ''}
            ${passwordField('password', '密码', !setup)}${setup ? passwordField('confirmPassword', '确认密码') : ''}
            ${formError}
            <button type="submit" class="btn btn-primary btn-lg">${setup ? '创建管理员账号' : '进入选品工作台'}${icon('arrowRight')}</button>
          </form>`}
      </div>
    </section>
  </div></main>`;
}

const signOut = '<button type="button" class="btn btn-ghost btn-sm" data-action="logout">' + icon('logout') + '退出登录</button>';
export function accountArea(mobile = false): string {
  const user = state.auth?.authRequired && state.auth.user;
  if (!user) return '';
  const name = esc(user.displayName || user.username);
  const identity = `<b title="${name}">${name}</b>${rolePill(user.role)}`;
  if (mobile) return `<button class="account-trigger" data-focus-key="account-trigger" data-action="account" aria-label="当前账号，${name}">${identity}${icon('chevron-down')}</button>`;
  const changePassword = user.role === 'viewer' ? ''
    : `<button class="btn btn-ghost btn-sm" data-action="password" data-focus-key="password-dialog">${icon('key')}修改密码</button>`;
  return `<div class="account-area"><div class="account-name">${icon('member')}${identity}</div>
    <div class="account-actions">${changePassword}${signOut}</div></div>`;
}

export function accountDialog(title: string, body: string, forced = false): string {
  return `<div class="modal-layer"><div class="modal-overlay" ${forced ? '' : 'data-action="close-modal"'}></div>
    <section class="modal account-dialog" role="dialog" aria-modal="true" aria-label="${title}">
      <div class="modal-head"><h2>${icon('shield')}${title}</h2>
      ${forced ? '' : `<button class="icon-btn" data-action="close-modal" data-focus-key="modal-close" aria-label="关闭">${icon('x')}</button>`}</div>
      ${body}</section></div>`;
}
export const renderAccount = () => accountDialog('当前账号', `<div class="modal-body">${accountArea()}</div>`);
export const renderPassword = (forced = false) => accountDialog('修改密码', `
  <form class="modal-body" data-form="password" novalidate>
    <p class="modal-desc">${forced ? '请先修改初始密码，再进入工作台。' : '请为自己的账号设置新密码。'}</p>
    ${passwordField('currentPassword', '当前密码', true)}
    ${passwordField('newPassword', '新密码')}${passwordField('confirmPassword', '确认新密码')}
    ${formError}
    <div class="modal-actions">${forced ? signOut : '<button type="button" class="btn btn-ghost" data-action="close-modal">取消</button>'}
      <button type="submit" class="btn btn-primary">保存新密码</button></div>
  </form>`, forced);

export const renderPasswordBlocked = () => accountDialog('修改密码', `
  <div class="modal-body">
    <p class="modal-desc">只读账号不允许自行修改密码，请联系管理员处理。</p>
    <div class="modal-actions">${signOut}</div>
  </div>`, true);

export const permissionCard = () => `<section class="card empty-card">
  <div class="empty-icon">${icon('lock')}</div><h2>当前账号没有访问权限</h2>
  <p>需要调整设置时，请联系管理员。</p>
  <div class="empty-actions"><button class="btn btn-primary" data-action="nav" data-page="monitor">返回今日选品</button></div></section>`;
