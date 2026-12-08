const MEMBERSHIP_TARGETS = new Set(['KEK', 'DB', 'DBX']);

function checkMembership(action, store, key, target, reasons) {
  if (!['add', 'remove'].includes(action)) {
    reasons.push(`${target} supports only "add" or "remove" actions`);
    return;
  }
  if (action === 'add' && store.has(key)) {
    reasons.push(`${target} already contains key "${key}"`);
  }
  if (action === 'remove' && !store.has(key)) {
    reasons.push(`${target} does not contain key "${key}"`);
  }
}

export function authorizeOperation(operation, bundle) {
  const reasons = [];
  const { target, action, key, signedBy } = operation;

  if (!key && target !== 'PK') {
    reasons.push(`operation on ${target} requires a key id`);
    return { ok: false, reasons };
  }

  switch (target) {
    case 'PK':
      if (action !== 'replace') reasons.push('PK supports only the "replace" action');
      if (!key) reasons.push('PK replacement requires a new key id');
      if (bundle.pk !== null && signedBy !== bundle.pk) {
        reasons.push(`PK update must be signed by the current PK ("${bundle.pk}")`);
      }
      break;
    case 'KEK':
      if (signedBy !== bundle.pk) {
        reasons.push(`KEK update must be signed by the current PK ("${bundle.pk ?? 'none'}")`);
      }
      checkMembership(action, bundle.kek, key, target, reasons);
      break;
    case 'DB':
    case 'DBX': {
      const authorized = bundle.pk !== null
        && (signedBy === bundle.pk || bundle.kek.has(signedBy));
      if (!authorized) {
        reasons.push(`${target} update must be signed by the PK or an enrolled KEK`);
      }
      const store = target === 'DB' ? bundle.db : bundle.dbx;
      checkMembership(action, store, key, target, reasons);
      break;
    }
    default:
      reasons.push(`unknown enrollment target "${target}" (expected PK, KEK, DB or DBX)`);
  }

  return { ok: reasons.length === 0, reasons };
}

export function applyOperation(bundle, operation) {
  const next = bundle.clone();
  const { target, action, key } = operation;

  if (target === 'PK') {
    next.pk = key;
    return next;
  }
  if (!MEMBERSHIP_TARGETS.has(target)) {
    throw new Error(`unknown enrollment target "${target}"`);
  }
  const store = target === 'KEK' ? next.kek : target === 'DB' ? next.db : next.dbx;
  if (action === 'add') store.add(key);
  else store.delete(key);
  return next;
}

export function inverseOperation(operation, bundleBefore) {
  if (operation.target === 'PK') {
    return { target: 'PK', action: 'replace', key: bundleBefore.pk };
  }
  return {
    target: operation.target,
    action: operation.action === 'add' ? 'remove' : 'add',
    key: operation.key,
  };
}
