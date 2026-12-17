import { renderIcons, escapeHtml } from '../util.js';
import { t } from '../i18n.js';

const ICONS = { success:'check-circle', error:'x-circle', warning:'alert-triangle', info:'info' };
const stack = () => document.getElementById('toast-stack');

export const Toast = {
  show({ title, msg = '', message = '', type = 'info', duration = 3000, action = null }) {
    const detail = message || msg;
    const el = document.createElement('div');
    el.className = `toast ${ICONS[type] ? type : 'info'}`;
    el.setAttribute('role', 'alert');
    // title, message and action label are plain text – never parsed as HTML
    el.innerHTML = `
      <i data-lucide="${ICONS[type] || 'info'}"></i>
      <div class="toast-body">
        <div class="toast-title"></div>
        ${detail ? '<div class="toast-msg"></div>' : ''}
      </div>
      ${action?.label ? '<button type="button" class="btn btn-secondary btn-sm toast-action"></button>' : ''}
      <button class="icon-btn toast-dismiss" style="width:24px;height:24px" aria-label="${escapeHtml(t('close'))}">
        <i data-lucide="x"></i>
      </button>
    `;
    el.querySelector('.toast-title').textContent = title == null ? '' : String(title);
    if (detail) el.querySelector('.toast-msg').textContent = String(detail);
    if (action?.label) el.querySelector('.toast-action').textContent = String(action.label);
    if (!ICONS[type]) type = 'info';

    let timer;
    const dismiss = () => {
      clearTimeout(timer);
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 260);
    };
    el.querySelector('.toast-dismiss')?.addEventListener('click', dismiss);
    const actBtn = el.querySelector('.toast-action');
    if (actBtn && action?.handler) {
      actBtn.addEventListener('click', () => {
        try { action.handler(); } catch (_) {}
        dismiss();
      });
    }
    stack().appendChild(el);
    renderIcons(el);

    timer = setTimeout(dismiss, duration);
    el.addEventListener('mouseenter', () => clearTimeout(timer));
    el.addEventListener('mouseleave', () => { timer = setTimeout(dismiss, 1000); });
  },

  success(title, msg) { this.show({ title, msg, type: 'success' }); },
  error(title, msg)   { this.show({ title, msg, type: 'error', duration: 5000 }); },
  warning(title, msg) { this.show({ title, msg, type: 'warning' }); },
  info(title, msg)    { this.show({ title, msg, type: 'info' }); }
};
