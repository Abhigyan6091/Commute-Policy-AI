const $ = id => document.getElementById(id);
let token = '', epoch = 0, controller = new AbortController();
let demoTokens = {};
let activeDraft = null;

function resetDraftPreview() {
  activeDraft = null;
  const preview = $('draft-preview');
  if (preview) preview.style.display = 'none';
}

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined && text !== null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

function clearSession() {
  epoch += 1;
  controller.abort();
  controller = new AbortController();
  token = '';
  resetDraftPreview();
  const promptEditor = $('prompt-policy-editor');
  if (promptEditor) promptEditor.style.display = 'none';
  try { localStorage.removeItem('commutepolicy_token'); } catch (e) {}
  $('messages').replaceChildren();
  $('token').value = '';
  $('admin-result').textContent = '';
  $('loading').textContent = '';
  $('session-status').textContent = 'Session cleared.';
  $('send').disabled = false;
  document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active'));
}

async function api(path, options = {}) {
  if (!token) throw new Error('No active session. Please select a corporate persona.');
  const response = await fetch(path, {
    ...options,
    signal: controller.signal,
    headers: {
      ...options.headers,
      Authorization: `Bearer ${token}`
    }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || data.answer || 'Request failed.');
  return data;
}

function decodePayload(jwt) {
  try {
    const base64Url = jwt.split('.')[1];
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(base64))));
  } catch (e) {
    return null;
  }
}

function setToken(nextToken, label = 'Connected') {
  controller.abort();
  controller = new AbortController();
  token = nextToken;
  $('token').value = nextToken;
  try { localStorage.setItem('commutepolicy_token', nextToken); } catch (e) {}

  const payload = decodePayload(nextToken);
  const badge = $('tenant-badge');

  if (payload && payload.company_id) {
    const companies = {
      'COMPANY_A': 'Apex Technologies',
      'COMPANY_B': 'Nova Digital',
      'COMPANY_C': 'Vertex Systems'
    };
    const cName = companies[payload.company_id] || payload.company_id;
    const roleName = payload.role === 'policy_admin' ? 'Sarah (Admin)' : (
      payload.company_id === 'COMPANY_A' ? 'Alex (Employee)' :
      payload.company_id === 'COMPANY_B' ? 'Priya (Employee)' : 'Rahul (Employee)'
    );
    badge.textContent = `${cName} · ${roleName}`;
    badge.style.display = 'inline-flex';
    $('session-status').textContent = `${label} as ${payload.company_id} (${payload.role}).`;

    // Highlight active preset button
    document.querySelectorAll('.preset-btn').forEach(btn => {
      const isMatch = demoTokens[btn.dataset.key] === nextToken;
      btn.classList.toggle('active', isMatch);
    });

    // Auto-open admin panel if admin role
    const adminPanel = $('admin-panel');
    if (adminPanel) {
      if (payload.role === 'policy_admin') {
        adminPanel.open = true;
      }
    }

    const authStatus = $('admin-auth-status');
    if (authStatus) {
      if (payload.role === 'policy_admin') {
        authStatus.className = 'role-badge success';
        authStatus.innerHTML = '<strong>Administrator Authorized:</strong> Policy prompt editing, file upload, version staging, and audit controls are unlocked.';
      } else {
        authStatus.className = 'role-badge warning';
        authStatus.innerHTML = '<strong>Employee Session Active:</strong> Policy uploads and lifecycle controls are restricted to administrators. Switch to <strong>Apex Administration (Sarah)</strong> above to manage policies.';
      }
    }

    resetDraftPreview();
    const promptEditor = $('prompt-policy-editor');
    if (promptEditor) {
      promptEditor.style.display = payload.role === 'policy_admin' ? 'block' : 'none';
    }
  } else {
    badge.textContent = 'Unknown Session';
    $('session-status').textContent = 'Custom token connected.';
    resetDraftPreview();
    const promptEditor = $('prompt-policy-editor');
    if (promptEditor) promptEditor.style.display = 'none';
  }
}

function renderAnswer(data) {
  const container = node('div', undefined, 'msg-assistant');

  // Header status pill
  const header = node('div', undefined, 'msg-header');
  const statusLabels = {
    'answered': 'POLICY COVERED',
    'not_covered': 'POLICY SILENT (ABSTAINED)',
    'needs_clarification': 'CLARIFICATION REQUIRED',
    'temporary_error': 'SYSTEM ERROR'
  };
  const pill = node('span', statusLabels[data.status] || data.status.replaceAll('_', ' ').toUpperCase(), `status-pill ${data.status}`);
  header.append(pill);
  container.append(header);

  // Direct AI Answer
  const answerText = data.clarifying_question
    ? `${data.answer}\n\nClarification Required: ${data.clarifying_question}`
    : data.answer;
  const answer = node('div', answerText, 'msg-answer');
  container.append(answer);

  // Verified Source Citations
  if (data.citations && data.citations.length > 0) {
    for (const c of data.citations) {
      const card = node('div', undefined, 'citation-card');
      const cardHeader = node('div', undefined, 'citation-header');
      const titleSpan = node('span', `SOURCE: ${c.document} · Section ${c.section || 'N/A'} — ${c.section_title}${c.page ? ` · Page ${c.page}` : ''}`);

      const copyBtn = node('button', 'Copy Ref', 'btn-copy');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(c.quote || '').then(() => {
          copyBtn.textContent = 'Copied';
          setTimeout(() => { copyBtn.textContent = 'Copy Ref'; }, 1500);
        });
      });

      cardHeader.append(titleSpan, copyBtn);
      const quote = node('blockquote', c.quote, 'citation-quote');
      card.append(cardHeader, quote);
      container.append(card);
    }
  }

  // Latency & Metadata Bar
  const meta = node('div', undefined, 'meta-bar');
  if (data.timings_ms && data.timings_ms.total) {
    const t = data.timings_ms;
    const parts = [`Latency: ${t.total.toFixed(1)}ms`];
    if (t.llm !== undefined) parts.push(`LLM: ${t.llm.toFixed(1)}ms`);
    if (t.dense !== undefined) parts.push(`Chroma: ${t.dense.toFixed(1)}ms`);
    if (t.hybrid !== undefined) parts.push(`RRF: ${t.hybrid.toFixed(1)}ms`);
    if (data.policy_version) parts.push(`Version: ${data.policy_version.substring(0, 8)}`);
    meta.append(node('span', parts.join(' · '), 'timing-badge'));
  }
  container.append(meta);

  return container;
}

async function askQuestion(text) {
  const q = text.trim();
  if (!q) return;

  const messages = $('messages');
  // Render user question
  const userMsg = node('div', q, 'msg-user');
  messages.append(userMsg);

  $('question').value = '';
  $('send').disabled = true;
  $('loading').textContent = 'Searching policy documents and validating citations...';
  messages.scrollTop = messages.scrollHeight;

  try {
    const data = await api('/api/v1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: q })
    });
    $('loading').textContent = '';
    const answerCard = renderAnswer(data);
    messages.append(answerCard);
  } catch (err) {
    $('loading').textContent = '';
    const errorCard = node('div', undefined, 'msg-assistant');
    errorCard.append(
      node('div', 'REQUEST ERROR', 'status-pill temporary_error'),
      node('div', err.message, 'msg-answer')
    );
    messages.append(errorCard);
  } finally {
    $('send').disabled = false;
    messages.scrollTop = messages.scrollHeight;
  }
}

// Preset persona buttons
async function initApp() {
  try {
    const res = await fetch('/api/v1/demo/tokens');
    if (res.ok) {
      demoTokens = await res.json();
    }
  } catch (e) {
    console.error('Failed to load demo tokens', e);
  }

  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.key;
      const tok = demoTokens[key];
      if (tok) {
        setToken(tok, `Switched persona`);
        // Add notification in chat
        const notice = node('div', undefined, 'welcome-card');
        notice.append(
          node('div', `Session switched to ${btn.querySelector('.persona-name').textContent.trim()} (${btn.querySelector('.persona-role').textContent.trim()}). Authenticated via signed corporate JWT claims.`)
        );
        $('messages').append(notice);
        $('messages').scrollTop = $('messages').scrollHeight;
      }
    });
  });

  // Suggested prompt chips
  document.querySelectorAll('.prompt-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      $('question').value = chip.dataset.q;
      askQuestion(chip.dataset.q);
    });
  });

  // 1-Click Sample Upload button
  const sampleBtn = $('load-sample-v2');
  if (sampleBtn) {
    sampleBtn.addEventListener('click', async () => {
      sampleBtn.disabled = true;
      sampleBtn.textContent = 'Ingesting & activating Version 2...';
      try {
        const res = await api('/api/v1/admin/demo-load-sample/2', { method: 'POST' });
        $('admin-result').textContent = `[SUCCESS] Version 2 activated.\n\nVersion ID: ${res.id}\nStatus: ${res.status}\nDocument: ${res.document_name}\nCreated: ${res.created_at}\n\nNote: Escort cutoff is now 9:00 PM (was 8:00 PM in v1).`;
        const alertMsg = node('div', undefined, 'msg-assistant');
        alertMsg.append(
          node('div', 'POLICY UPDATE ACTIVATED', 'status-pill answered'),
          node('div', 'Version 2 has been activated for Apex Technologies. The female security escort requirement cutoff is now 9:00 PM (previously 8:00 PM). Ask "When is a security escort mandatory?" to verify the live update!')
        );
        $('messages').append(alertMsg);
        $('messages').scrollTop = $('messages').scrollHeight;
      } catch (err) {
        if (err.message && err.message.includes('Policy administrator role required')) {
          $('admin-result').textContent = `[ACCESS DENIED] Policy administrator role required.\n\nYou are currently authenticated as an Employee. Uploading, activating policies, and viewing audit trails require the "policy_admin" role.\n\nQuick Fix: Click "Apex Administration (Sarah · Policy Admin)" under Corporate Client Session above, then try again.`;
        } else {
          $('admin-result').textContent = `[ERROR] Activation failed: ${err.message}`;
        }
      } finally {
        sampleBtn.disabled = false;
        sampleBtn.textContent = 'Activate Policy Version 2 (Apex 9 PM Escort)';
      }
    });
  }

  // 1-Click Reset to Version 1 button
  const resetBtn = $('load-sample-v1');
  if (resetBtn) {
    resetBtn.addEventListener('click', async () => {
      resetBtn.disabled = true;
      resetBtn.textContent = 'Resetting to Version 1...';
      try {
        const res = await api('/api/v1/admin/demo-load-sample/1', { method: 'POST' });
        $('admin-result').textContent = `[SUCCESS] Reset to Version 1 complete.\n\nVersion ID: ${res.id}\nStatus: ${res.status}\nDocument: ${res.document_name}\nCreated: ${res.created_at}\n\nNote: Escort cutoff is reset to 8:00 PM baseline.`;
        const alertMsg = node('div', undefined, 'msg-assistant');
        alertMsg.append(
          node('div', 'POLICY RESET TO BASELINE (v1)', 'status-pill answered'),
          node('div', 'Version 1 baseline has been restored for Apex Technologies. The escort cutoff is back to 8:00 PM. Ask "When is a security escort mandatory?" to verify.')
        );
        $('messages').append(alertMsg);
        $('messages').scrollTop = $('messages').scrollHeight;
      } catch (err) {
        if (err.message && err.message.includes('Policy administrator role required')) {
          $('admin-result').textContent = `[ACCESS DENIED] Policy administrator role required.\n\nSwitch to "Apex Administration (Sarah · Policy Admin)" above to reset baseline policies.`;
        } else {
          $('admin-result').textContent = `[ERROR] Reset failed: ${err.message}`;
        }
      } finally {
        resetBtn.disabled = false;
        resetBtn.textContent = 'Reset to Baseline Version 1 (Apex 8 PM Escort)';
      }
    });
  }

  // Restore saved session or auto-connect default Apex Employee
  try {
    const saved = localStorage.getItem('commutepolicy_token');
    if (saved) {
      setToken(saved, 'Restored saved session');
    } else if (demoTokens['COMPANY_A_employee']) {
      setToken(demoTokens['COMPANY_A_employee'], 'Auto-connected default');
    }
  } catch (e) {
    if (demoTokens['COMPANY_A_employee']) {
      setToken(demoTokens['COMPANY_A_employee'], 'Auto-connected default');
    }
  }
}

// Session form
$('session').addEventListener('submit', event => {
  event.preventDefault();
  const next = $('token').value.trim();
  if (next) setToken(next, 'Custom token applied');
});

$('logout').addEventListener('click', () => {
  clearSession();
  const badge = $('tenant-badge');
  if (badge) badge.style.display = 'none';
});

// Chat submit form
$('question-form').addEventListener('submit', event => {
  event.preventDefault();
  askQuestion($('question').value);
});

// Submit on Enter without Shift
$('question').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('question-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  }
});

// Manual File Upload
$('upload').addEventListener('submit', async event => {
  event.preventDefault();
  const file = $('policy').files[0];
  if (!file) return;

  const form = new FormData();
  form.append('file', file);
  $('admin-result').textContent = 'Ingesting and vectorizing document...';

  try {
    const res = await api('/api/v1/admin/policies/upload', {
      method: 'POST',
      body: form
    });
    $('admin-result').textContent = `[SUCCESS] Policy document activated:\n${JSON.stringify(res, null, 2)}`;
  } catch (err) {
    if (err.message && err.message.includes('Policy administrator role required')) {
      $('admin-result').textContent = `[ACCESS DENIED] Policy administrator role required.\n\nYou are currently authenticated as an Employee. Uploading and activating policies requires the "policy_admin" role.\n\nQuick Fix: Click "Apex Administration (Sarah · Policy Admin)" under Corporate Client Session above to grant administrator access, then click Upload.`;
    } else {
      $('admin-result').textContent = `[ERROR] Upload failed: ${err.message}`;
    }
  }
});

// Admin buttons
$('versions').addEventListener('click', async () => {
  try {
    const list = await api('/api/v1/admin/policies/versions');
    $('admin-result').textContent = JSON.stringify(list, null, 2);
  } catch (err) {
    if (err.message && err.message.includes('Policy administrator role required')) {
      $('admin-result').textContent = `[ACCESS DENIED] Policy administrator role required.\n\nClick "Apex Administration (Sarah · Policy Admin)" above to view active policy versions.`;
    } else {
      $('admin-result').textContent = err.message;
    }
  }
});

$('audit').addEventListener('click', async () => {
  try {
    const events = await api('/api/v1/admin/audit?limit=20');
    $('admin-result').textContent = JSON.stringify(events, null, 2);
  } catch (err) {
    if (err.message && err.message.includes('Policy administrator role required')) {
      $('admin-result').textContent = `[ACCESS DENIED] Policy administrator role required.\n\nClick "Apex Administration (Sarah · Policy Admin)" above to view the security audit log.`;
    } else {
      $('admin-result').textContent = err.message;
    }
  }
});

// Admin Prompt-Based Policy Draft Generation
const promptForm = $('prompt-draft-form');
if (promptForm) {
  promptForm.addEventListener('submit', async event => {
    event.preventDefault();
    const promptInput = $('policy-prompt');
    const generateBtn = $('generate-draft-btn');
    const promptText = promptInput.value.trim();
    if (!promptText) return;

    generateBtn.disabled = true;
    generateBtn.textContent = 'Generating policy file via LLM...';
    $('admin-result').textContent = 'Analyzing active policy sections and generating updated policy file...';

    try {
      const draft = await api('/api/v1/admin/policies/prompt-draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: promptText })
      });
      activeDraft = draft;

      $('draft-action-tag').textContent = draft.action.toUpperCase();
      $('draft-section-label').textContent = `Section ${draft.section_number} — ${draft.section_title}`;
      $('draft-filename').textContent = draft.filename;
      $('draft-filepath').textContent = draft.file_path;
      $('draft-summary').textContent = draft.summary;

      const prevBlock = $('draft-prev-block');
      if (draft.previous_section_text) {
        prevBlock.style.display = 'flex';
        $('draft-prev-text').textContent = draft.previous_section_text;
      } else {
        prevBlock.style.display = 'none';
      }
      $('draft-next-text').textContent = draft.updated_section_text;

      const confirmBtn = $('confirm-activate-draft');
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Confirm & Activate Policy';
      $('draft-preview').style.display = 'flex';

      $('admin-result').textContent = `[DRAFT CREATED] New policy file generated.\n\nFile: ${draft.filename}\nLocation: ${draft.file_path}\nTarget: Section ${draft.section_number} — ${draft.section_title}\nSummary: ${draft.summary}\n\nReview the diff preview above and click "Confirm & Activate Policy" to make it live.`;

      const notice = node('div', undefined, 'msg-assistant');
      notice.append(
        node('div', 'POLICY DRAFT FILE GENERATED', 'status-pill needs_clarification'),
        node('div', `Created new policy file "${draft.filename}" (${draft.file_path}) updating Section ${draft.section_number} — ${draft.section_title}. Summary: ${draft.summary} Review and click "Confirm & Activate Policy" in the Admin panel to publish it live.`)
      );
      $('messages').append(notice);
      $('messages').scrollTop = $('messages').scrollHeight;
    } catch (err) {
      $('admin-result').textContent = `[ERROR] Draft generation failed: ${err.message}`;
    } finally {
      generateBtn.disabled = false;
      generateBtn.textContent = 'Generate Policy Draft';
    }
  });
}

// Confirm & Activate Generated Policy Draft
const confirmDraftBtn = $('confirm-activate-draft');
if (confirmDraftBtn) {
  confirmDraftBtn.addEventListener('click', async () => {
    if (!activeDraft) return;
    confirmDraftBtn.disabled = true;
    confirmDraftBtn.textContent = 'Indexing & Activating...';

    try {
      const activated = await api(`/api/v1/admin/policies/prompt-draft/${activeDraft.draft_id}/activate`, {
        method: 'POST'
      });
      confirmDraftBtn.textContent = 'Activated';
      $('admin-result').textContent = `[SUCCESS] Generated policy file activated!\n\nFile: ${activeDraft.filename}\nVersion ID: ${activated.id}\nVersion Number: ${activated.number}\nStatus: ${activated.status}\nCreated: ${activated.created}`;

      const alertMsg = node('div', undefined, 'msg-assistant');
      alertMsg.append(
        node('div', 'PROMPT POLICY UPDATE ACTIVATED', 'status-pill answered'),
        node('div', `File "${activeDraft.filename}" (Version ${activated.number}) is now ACTIVE for ${activeDraft.company_id}. Section ${activeDraft.section_number} — ${activeDraft.section_title} has been updated. Ask a policy question in chat to verify the live change!`)
      );
      $('messages').append(alertMsg);
      $('messages').scrollTop = $('messages').scrollHeight;
    } catch (err) {
      confirmDraftBtn.disabled = false;
      confirmDraftBtn.textContent = 'Confirm & Activate Policy';
      $('admin-result').textContent = `[ERROR] Activation failed: ${err.message}`;
    }
  });
}

// Authenticated Download of Generated Policy File
const downloadDraftBtn = $('download-draft-file');
if (downloadDraftBtn) {
  downloadDraftBtn.addEventListener('click', async () => {
    if (!activeDraft || !token) return;
    try {
      const response = await fetch(activeDraft.download_url, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!response.ok) throw new Error('Failed to download generated policy file.');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = activeDraft.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      $('admin-result').textContent = `[ERROR] Download failed: ${err.message}`;
    }
  });
}

window.addEventListener('DOMContentLoaded', initApp);
