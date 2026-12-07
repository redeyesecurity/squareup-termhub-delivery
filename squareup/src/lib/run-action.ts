'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { classifyActionFailure, type ActionFailureKind } from '@/lib/action-failure';

/**
 * Wraps a server-action call so a non-Next response (an edge 403, a 5xx, a
 * dropped connection) cannot throw past this hook and reach the nearest
 * React error boundary, taking the whole page with it (SQ-883, #288).
 *
 * React 19's own `<form action={fn}>` submission has no seam for this: the
 * browser posts the form, Next's client runtime cannot parse whatever came
 * back, and it throws "An unexpected response was received from the server"
 * as an uncaught error before any of our code sees it. Calling the action as
 * a plain async function from a controlled submit handler keeps that
 * rejection in a promise we own, so it can be caught, classified, and shown
 * inline instead.
 *
 * A `redirect()` (or `notFound()`) thrown by a server action that actually
 * ran is Next's own control flow, carried as an error with a `NEXT_REDIRECT`
 * / `NEXT_NOT_FOUND` digest, not a failure of the call. That is rethrown
 * rather than classified, so navigation on a genuine save still works
 * exactly as it did before this hook existed.
 */

export interface SafeActionOutcome {
  ok: boolean;
  kind?: ActionFailureKind;
  message?: string;
}

type ServerAction = (formData: FormData) => Promise<void> | void;

function isNextControlFlow(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const digest = (err as { digest?: unknown }).digest;
  return typeof digest === 'string' && (digest.startsWith('NEXT_REDIRECT') || digest.startsWith('NEXT_NOT_FOUND'));
}

export function useSafeAction(action: ServerAction) {
  const [pending, setPending] = useState(false);
  const [kind, setKind] = useState<ActionFailureKind | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const lastFormData = useRef<FormData | null>(null);
  const mounted = useRef(true);

  useEffect(() => () => {
    mounted.current = false;
  }, []);

  const run = useCallback(async (formData: FormData): Promise<SafeActionOutcome> => {
    lastFormData.current = formData;
    if (mounted.current) {
      setPending(true);
      setKind(null);
      setMessage(null);
    }
    try {
      await action(formData);
      if (mounted.current) {
        setPending(false);
        setKind(null);
        setMessage(null);
      }
      return { ok: true };
    } catch (err) {
      // A successful save that redirects is not a failure: let Next handle
      // the navigation, do not swallow it into an inline error message.
      if (isNextControlFlow(err)) throw err;
      const failure = classifyActionFailure(err);
      if (mounted.current) {
        setPending(false);
        setKind(failure.kind);
        setMessage(failure.message);
      }
      return { ok: false, kind: failure.kind, message: failure.message };
    }
  }, [action]);

  const retry = useCallback((): Promise<SafeActionOutcome> => {
    if (!lastFormData.current) return Promise.resolve({ ok: false });
    return run(lastFormData.current);
  }, [run]);

  const dismiss = useCallback(() => {
    setKind(null);
    setMessage(null);
  }, []);

  return { pending, kind, message, run, retry, dismiss };
}
