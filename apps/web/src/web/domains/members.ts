import { api } from '../api.js';
import { errMessage, isCancelled } from '../core/feedback.js';
import { render } from '../core/shell.js';
import { canManageMembers, state } from '../store.js';

export async function loadUsers(): Promise<void> {
  const users = state.users;
  if (!canManageMembers() || users.loading) return;
  users.loading = true;
  users.error = '';
  render();
  try {
    users.items = (await api.listUsers()).items;
  } catch (err) {
    if (isCancelled(err)) return;
    users.error = errMessage(err);
  } finally {
    users.loading = false;
    render();
  }
}
