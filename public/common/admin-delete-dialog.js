function ensureDeleteDialogStyles(doc) {
  if (doc.querySelector('#reactusDeleteDialogStyles')) return;
  const style = doc.createElement('style');
  style.id = 'reactusDeleteDialogStyles';
  style.textContent = `
    #reactusDeleteDialog{width:min(440px,calc(100vw - 28px));padding:18px;border:1px solid #354253;border-radius:14px;background:#0d141c;color:#eef3f8;box-shadow:0 22px 70px rgba(0,0,0,.55)}
    #reactusDeleteDialog::backdrop{background:rgba(0,0,0,.58)}
    #reactusDeleteDialog h3{margin:0 0 8px;font-size:16px}
    #reactusDeleteDialog p{margin:0 0 14px;color:#aab5c2;font-size:13px;line-height:1.5}
    .reactus-delete-actions{display:grid;gap:8px}
    .reactus-delete-actions button{width:100%;justify-content:center}
  `;
  doc.head?.append(style);
}

function fallbackRecurringScope(title, win) {
  const answer = win.prompt(
    `「${title}」は繰り返し予定です。削除範囲を番号で入力してください（キャンセルで中止）:\n` +
    '1: この回だけ削除\n2: これ以降を削除\n3: 繰り返し全体を削除',
    '',
  );
  if (answer === null) return null;
  const trimmed = String(answer).trim();
  if (trimmed === '1') return 'instance';
  if (trimmed === '2') return 'future';
  if (trimmed === '3') return 'series';
  return null;
}

export function chooseDeleteScope(event, { doc = document, win = window } = {}) {
  const title = String(event?.summary || 'この予定');
  if (!event?.recurringEventId) {
    return Promise.resolve(win.confirm(`「${title}」を削除しますか？`) ? 'instance' : null);
  }

  if (typeof doc?.createElement !== 'function') {
    return Promise.resolve(fallbackRecurringScope(title, win));
  }

  let dialog = doc.querySelector('#reactusDeleteDialog');
  if (!dialog) {
    dialog = doc.createElement('dialog');
    dialog.id = 'reactusDeleteDialog';
    doc.body?.append(dialog);
  }
  if (typeof dialog.showModal !== 'function') {
    return Promise.resolve(fallbackRecurringScope(title, win));
  }

  ensureDeleteDialogStyles(doc);
  dialog.replaceChildren();

  const heading = doc.createElement('h3');
  heading.textContent = '繰り返し予定の削除';
  const desc = doc.createElement('p');
  desc.textContent = `「${title}」の削除範囲を選択してください。キャンセルすると削除は実行されません。`;

  const actions = doc.createElement('div');
  actions.className = 'reactus-delete-actions';

  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      resolve(value);
    };

    const choices = [
      { scope: 'instance', label: 'この回だけ削除', className: 'small danger' },
      { scope: 'future', label: 'これ以降を削除', className: 'small danger' },
      { scope: 'series', label: '繰り返し全体を削除', className: 'small danger' },
      { scope: null, label: 'キャンセル', className: 'ghost' },
    ];
    for (const choice of choices) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = choice.className;
      button.dataset.deleteScope = choice.scope || 'cancel';
      button.textContent = choice.label;
      button.addEventListener('click', () => finish(choice.scope));
      actions.append(button);
    }

    const onCancel = ev => {
      ev.preventDefault();
      finish(null);
    };
    const onClose = () => finish(null);
    dialog.addEventListener('cancel', onCancel, { once: true });
    dialog.addEventListener('close', onClose, { once: true });

    dialog.append(heading, desc, actions);
    dialog.showModal();
  });
}
