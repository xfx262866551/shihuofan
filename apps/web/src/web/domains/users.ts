import { api } from '../api.js';
import { errMessage, toast, isCancelled } from '../core/feedback.js';
import { clearSession, reconnect, enterSession } from '../core/session.js';
import { canManageMembers, state } from '../store.js';
import { loadUsers } from './members.js';
import { setSubmitBusy } from '../shared/ui/forms.js';

export async function submitAccount(form: HTMLFormElement, kind: string): Promise<void> {
  const auth = state.auth;
  if (!auth || form.hasAttribute('aria-busy')) return;
  const data = new FormData(form);
  const value = (key: string) => String(data.get(key) ?? '');
  const username = value('username').trim();
  const displayName = value('displayName').trim();
  const password = value('password');
  const newPassword = value('newPassword');
  const currentPassword = value('currentPassword');
  const mustChangePassword = data.has('mustChangePassword');
  const feedback = form.querySelector<HTMLElement>('[role=alert]')!;
  const fail = (reason: string) => {
    feedback.textContent = reason;
    feedback.hidden = false;
    feedback.scrollIntoView({ block: 'nearest' });
  };
  if (data.has('username') && !username) return fail('请填写用户名。');
  if (data.has('displayName') && (username.length < 3 || username.length > 32)) return fail('用户名请填写 3 至 32 个字符。');
  if (data.has('displayName') && !displayName) return fail('请填写显示名称。');
  if (kind === 'login' && !password) return fail('请输入密码。');
  if (kind === 'password' && !currentPassword) return fail('请输入当前密码。');
  if (kind !== 'login' && (data.has('password') || data.has('newPassword')) && (password || newPassword).length < 8) return fail('密码至少需要 8 个字符。');
  if (data.has('confirmPassword') && value('confirmPassword') !== (newPassword || password)) return fail('两次填写的密码不一致，请重新确认。');
  if (kind === 'password' && currentPassword === newPassword) return fail('新密码不能和当前密码相同。');
  feedback.hidden = true;
  setSubmitBusy(form, true);
  try {
    if (kind === 'login' || kind === 'setup') {
      const { user, csrfToken, capabilities } = kind === 'login' ? await api.login({ username, password }) : await api.setup({ username, displayName, password });
      clearSession();
      await enterSession({ authRequired: true, initialized: true, user, csrfToken, capabilities });
    } else if (kind === 'password' && auth.user) {
      const result = await api.changePassword({ currentPassword, newPassword });
      clearSession();
      await enterSession({ authRequired: true, initialized: true, ...result });
      if (!state.auth?.user) return;
      toast('success', '密码已修改');
    } else if (kind === 'member' && canManageMembers() && state.modal?.kind === 'member') {
      const { mode, id } = state.modal;
      const role = value('role');
      if (mode === 'create' || mode === 'role') {
        if (role !== 'admin' && role !== 'operator' && role !== 'viewer') return fail('请选择成员角色。');
        if (mode === 'create') await api.createUser({ username, displayName, password, role, mustChangePassword });
        else if (id) await api.updateUser(id, { role });
      } else {
        const user = state.users.items.find(item => item.id === id);
        if (!user) return fail('找不到这位成员，请刷新后重试。');
        await api.updateUser(user.id, mode === 'toggle' ? { enabled: !user.enabled } : { password, mustChangePassword });
      }
      state.modal = null;
      if (id && id === auth.user?.id) await reconnect(false);
      else await loadUsers();
      toast('success', mode === 'create' ? '成员已创建' : mode === 'role' ? '角色已更新' : mode === 'reset' ? '密码已重置' : '成员状态已更新');
    }
  } catch (err) {
    if (isCancelled(err)) return;
    if (form.isConnected) {
      form.querySelectorAll<HTMLInputElement>('input[type=password]').forEach(field => { field.value = ''; });
      fail(errMessage(err));
    }
    else if (auth === state.auth) toast('error', errMessage(err));
  } finally {
    setSubmitBusy(form, false);
  }
}
