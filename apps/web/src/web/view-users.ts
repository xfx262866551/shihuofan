import { esc, fmtTime } from './format.js';
import { icon, spinner } from './icons.js';
import { state } from './store.js';
import type { Member, MemberDialog, Role } from './types.js';
import { accountDialog, displayNameField, formError, passwordField, roleNames, rolePill, usernameField } from './view-auth.js';

const descriptions: Record<Role, string> = {
  admin: '管理成员、费率和预算。只有管理员能进入服务配置，设置连接和授权码。',
  operator: '可启动选品、核对报价、审核商品和导出资料。费率和预算只能查看。',
  viewer: '可查看选品记录、商品、费率和预算，不能修改、审核或导出。'
};

const roleCards = (selected: Role) => `<fieldset class="role-options"><legend class="field-label">成员角色</legend>
  ${(['admin', 'operator', 'viewer'] as const).map(role => `
    <label><input type="radio" name="role" value="${role}" ${role === selected ? 'checked' : ''}>
      <span><b>${roleNames[role]}</b><small>${descriptions[role]}</small></span></label>`).join('')}</fieldset>`;

function memberRow(member: Member): string {
  const self = member.id === state.auth?.user?.id;
  const button = (mode: MemberDialog['mode'], label: string) =>
    `<button class="btn btn-sm ${mode === 'toggle' && member.enabled ? 'btn-danger-ghost' : 'btn-ghost'}"
       data-action="member" data-focus-key="member-${mode}-${member.id}" data-mode="${mode}" data-id="${member.id}">${label}</button>`;
  return `<li class="member-row">
    <div class="member-person"><span aria-hidden="true">${esc(Array.from(member.displayName || member.username)[0] ?? '')}</span>
      <div><h3>${esc(member.displayName)}${self ? '（我）' : ''}</h3><small>${esc(member.username)}</small></div></div>
    <div class="member-meta">${rolePill(member.role)}
      <span class="member-status ${member.enabled ? 'enabled' : ''}">${member.enabled ? '启用中' : '已停用'}</span></div>
    <div class="member-time"><small>上次登录</small>${member.lastLoginAt ? esc(fmtTime(member.lastLoginAt, false)) : '尚未登录'}</div>
    <div class="member-actions">${button('role', '调整角色')}${self ? '<button class="btn btn-sm btn-ghost" data-action="password" data-focus-key="member-password">修改密码</button>' : button('reset', '重置密码')}
      ${button('toggle', member.enabled ? '停用' : '启用')}</div>
  </li>`;
}

export function renderUsers(): string {
  const { items, loading, error } = state.users;
  return `<section class="page-head"><div><h1>成员与权限</h1><p class="page-sub">为每位同事分配独立账号，按分工设置权限。</p></div>
    <div class="page-head-actions"><button class="icon-btn" data-action="refresh-users" aria-label="刷新成员" ${loading ? 'disabled' : ''}>${loading ? spinner() : icon('refresh')}</button>
      <button class="btn btn-primary" data-action="member" data-focus-key="member-create" data-mode="create">${icon('plus')}新建成员</button></div></section>
    <section class="card member-list"><div class="card-head"><h2>团队成员</h2><span class="count-pill">共 ${items.length} 人</span></div>
      ${error ? `<p class="error-box" role="alert">${esc(error)} <button data-action="refresh-users">重试</button></p>` : ''}
      ${loading && !items.length ? '<div class="skeleton-card"><div class="skeleton-row"></div></div>' : ''}
      <ul>${items.map(memberRow).join('')}</ul></section>`;
}

export function renderMemberDialog(dialog: MemberDialog): string {
  const member = state.users.items.find(item => item.id === dialog.id);
  const mode = dialog.mode;
  const title = mode === 'create' ? '新建成员' : mode === 'role' ? '调整角色' : mode === 'reset' ? '重置密码' :
    member?.enabled ? '停用成员' : '启用成员';
  return accountDialog(title, `<form class="modal-body" data-form="member" novalidate>
    ${member ? `<p class="modal-desc">${esc(member.displayName)}（${esc(member.username)}）</p>` : ''}
    ${mode === 'create' ? usernameField() + displayNameField + passwordField('password', '初始密码') : ''}
    ${mode === 'create' || mode === 'role' ? roleCards(member?.role ?? 'operator') : ''}
    ${mode === 'reset' ? passwordField('password', '新密码') + passwordField('confirmPassword', '确认新密码') : ''}
    ${mode === 'create' || mode === 'reset' ? `<label class="password-toggle"><input type="checkbox" name="mustChangePassword" checked>${mode === 'create' ? '首次' : '下次'}登录需修改密码</label>` : ''}
    ${mode === 'toggle' ? `<p>${member?.enabled ? '停用后，该成员将无法登录工作台。' : '启用后，该成员可以重新登录工作台。'}</p>` : ''}
    ${formError}<div class="modal-actions"><button type="button" class="btn btn-ghost" data-action="close-modal" data-focus-key="modal-cancel">取消</button>
      <button type="submit" class="btn ${mode === 'toggle' && member?.enabled ? 'btn-danger' : 'btn-primary'}">${mode === 'create' ? '创建成员' : mode === 'role' ? '保存角色' : mode === 'reset' ? '确认重置' : member?.enabled ? '确认停用' : '确认启用'}</button></div>
  </form>`);
}
