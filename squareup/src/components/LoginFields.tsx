'use client';

import { useEffect, useRef } from 'react';

/**
 * Present the sign-in fields empty, whatever the browser wants to do.
 *
 * The page ships with no value and no placeholder; what fills the handle in is
 * the viewer's own password manager. `autocomplete="off"` does not stop that,
 * and browsers ignore it on login forms deliberately, because sites used to
 * abuse it to break password managers.
 *
 * So the field is cleared on mount instead. Autofill lands asynchronously and
 * can land more than once, so this clears across a few frames rather than
 * trusting a single tick. Clearing is all it does: the manager's dropdown is
 * still there on focus, so a saved credential is one click away and nothing is
 * actually taken away.
 */
export function LoginFields() {
  const handleRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let frames = 0;
    let raf = 0;
    const clear = () => {
      for (const el of [handleRef.current, passwordRef.current]) {
        // Do not fight the person who has started typing.
        if (el && el.value && document.activeElement !== el) el.value = '';
      }
      if (++frames < 30) raf = requestAnimationFrame(clear);
    };
    raf = requestAnimationFrame(clear);
    handleRef.current?.focus();
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <>
      <div className="mb-3">
        <label className="label" htmlFor="handle">Handle or email</label>
        <input
          ref={handleRef}
          id="handle"
          name="handle"
          autoComplete="username"
          defaultValue=""
          required
          className="field"
        />
      </div>
      <div className="mb-4">
        <label className="label" htmlFor="password">Password</label>
        <input
          ref={passwordRef}
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          defaultValue=""
          required
          className="field"
        />
      </div>
    </>
  );
}
