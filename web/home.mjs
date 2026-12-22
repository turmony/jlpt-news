const statusEl = document.querySelector('#model-status');
const logoutBtn = document.querySelector('#logout');

async function loadStatus() {
  try {
    const res = await fetch('/api/news/models');
    if (res.status === 401) {
      location.replace('/login.html');
      return;
    }
    const data = await res.json();
    if (!res.ok) {
      statusEl.textContent = data?.error?.reason || data?.error || `读取失败（${res.status}）`;
      return;
    }
    const provider = (data.providers || []).find(p => p.id === data.provider)?.label || data.provider || '未配置';
    const model = (data.models || []).find(m => m.id === data.selected)?.name || data.selected || '未选择';
    const analysis = data.analysis;
    const analysisPart = analysis && !analysis.follow_default && analysis.selected
      ? ` · 分析模型：${(data.models || []).find(m => m.id === analysis.selected)?.name || analysis.selected}`
      : '';
    statusEl.textContent = `来源：${provider} · 日常模型：${model}${analysisPart}（可选 ${(data.models || []).length} 个模型）`;
  } catch {
    statusEl.textContent = '无法读取模型状态';
  }
}

logoutBtn?.addEventListener('click', async () => {
  logoutBtn.disabled = true;
  try {
    await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  } finally {
    location.replace('/login.html');
  }
});

loadStatus();
