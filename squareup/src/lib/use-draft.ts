'use client';

import { useEffect, useState } from 'react';
import { draftKey } from '@/lib/action-failure';

/**
 * Mirrors an editor field to sessionStorage so a save refused at the edge,
 * or a plain reload, does not lose what was typed (SQ-883, #288).
 *
 * Every access is wrapped in try/catch: sessionStorage can throw (private
 * browsing, a full quota, an iframe with storage blocked), and a draft that
 * cannot be saved is not worse than the crash this hook exists to replace,
 * so a storage failure degrades to "no draft" rather than surfacing an error
 * of its own.
 *
 * Restoring is conditional. The draft is applied only when the field it
 * would overwrite is empty, or still holds the same server value the draft
 * was taken against: a stale draft from before someone else's concurrent
 * save must never clobber their edit. That comparison is why the stored
 * record carries the server value alongside the typed one, not just the text.
 */

interface StoredDraft {
  value: string;
  serverValue: string;
}

function safeRead(storageKey: string): StoredDraft | null {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDraft>;
    if (typeof parsed.value === 'string' && typeof parsed.serverValue === 'string') {
      return { value: parsed.value, serverValue: parsed.serverValue };
    }
  } catch {
    // Unreadable or unavailable: treat as no draft rather than fail the page.
  }
  return null;
}

function safeWrite(storageKey: string, draft: StoredDraft) {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(draft));
  } catch {
    // Best-effort mirror; a lost keystroke here is not the bug SQ-883 fixes.
  }
}

function safeClear(storageKey: string) {
  try {
    sessionStorage.removeItem(storageKey);
  } catch {
    // Nothing to do if storage is unavailable; there is nothing to clear.
  }
}

export function useDraft(kind: string, entityKey: string, field: string, serverValue: string) {
  const storageKey = draftKey(kind, entityKey, field);
  const [restoreValue, setRestoreValue] = useState<string | null>(null);

  // Read once, after mount (sessionStorage does not exist during SSR), so the
  // server-rendered field and the first client render still agree and only a
  // deliberate patch afterwards applies the draft.
  useEffect(() => {
    const saved = safeRead(storageKey);
    if (!saved) return;
    const stillCurrent = serverValue === '' || saved.serverValue === serverValue;
    if (stillCurrent && saved.value !== serverValue) setRestoreValue(saved.value);
    // storageKey and serverValue are effectively stable for the life of a
    // given editor instance (the parent remounts the form on a fresh
    // server value via its own `key`), so this intentionally runs once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  function onChange(value: string) {
    safeWrite(storageKey, { value, serverValue });
  }

  function clear() {
    safeClear(storageKey);
  }

  return { restoreValue, onChange, clear };
}
