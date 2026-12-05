const form = document.querySelector('#notification-form');
const fields = document.querySelector('#notification-fields');
const { enabled, serverUrl, topic, token, clearToken } = form.elements;
const clearTokenLabel = document.querySelector('#clear-token-label');
const tokenStatus = document.querySelector('#token-status');
const status = document.querySelector('#notification-status');
const errorMessage = document.querySelector('#notification-error');
const endpoint = new URL('./api/settings/notifications', import.meta.url);

function syncRequiredFields() {
  serverUrl.required = topic.required = enabled.checked;
}

function render(settings, saved = false) {
  enabled.checked = settings.enabled;
  serverUrl.value = settings.serverUrl;
  topic.value = settings.topic;
  token.value = '';
  clearToken.checked = token.disabled = false;
  clearTokenLabel.hidden = !settings.tokenConfigured;
  tokenStatus.textContent = settings.tokenConfigured ? '已配置。服务地址不变时，留空会保留现有令牌。' : '未配置令牌。';
  status.textContent = (saved ? '设置已保存，' : '') + (settings.enabled ? '通知已启用。' : '通知已关闭。');
  syncRequiredFields();
}

async function requestSettings(options) {
  const response = await fetch(endpoint, { ...options, signal: AbortSignal.timeout(8000) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '暂时无法访问通知设置。');
  return result;
}

enabled.addEventListener('change', syncRequiredFields);
clearToken.addEventListener('change', () => { token.disabled = clearToken.checked; });
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (fields.disabled) return;
  const settings = { enabled: enabled.checked, serverUrl: serverUrl.value, topic: topic.value };
  if (clearToken.checked) settings.token = '';
  else if (token.value.trim()) settings.token = token.value;

  fields.disabled = true;
  errorMessage.textContent = '';
  status.textContent = '正在保存…';
  try {
    render(await requestSettings({
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    }), true);
  } catch (error) {
    status.textContent = '';
    errorMessage.textContent = error.name === 'TimeoutError' ? '保存超时，请刷新页面确认配置。' : error.message;
  } finally {
    fields.disabled = false;
  }
});

requestSettings().then(settings => {
  render(settings);
  fields.disabled = false;
}).catch(() => {
  status.textContent = '';
  errorMessage.textContent = '暂时无法读取通知设置，请刷新页面重试。';
});
