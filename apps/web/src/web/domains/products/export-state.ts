import type { ExportFormat } from '../../types.js';

export type ExportPhase = 'idle' | 'preparing' | 'downloading' | 'done' | 'failed';
export const progressLabel = {
  idle: '', preparing: '正在准备…', downloading: '正在下载…', done: '已开始下载', failed: '下载失败',
} satisfies Record<ExportPhase, string>;

export class ExportState {
  phase: ExportPhase = 'idle';
  format: ExportFormat | null = null;
  message = '';

  get busy() { return this.phase === 'preparing' || this.phase === 'downloading'; }

  begin(format: ExportFormat) {
    if (this.busy) return false;
    this.message = '';
    this.format = format;
    this.phase = 'preparing';
    return true;
  }

  downloading() {
    if (this.phase === 'preparing') this.phase = 'downloading';
  }

  finish(success: boolean, message = '') {
    if (!this.busy) return;
    this.phase = success ? 'done' : 'failed';
    this.message = message;
  }
}
