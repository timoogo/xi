"use client";

import { useLayoutEffect } from "react";

/** The root layout's language: the pages outside a zone (home, 404) are in English. */
export const DEFAULT_LANGUAGE = "en";

/**
 * Declares the language of a zone of the app on `<html>` while the zone is shown. The zone's own
 * root element carries the same `lang` for the server-rendered HTML; this covers what renders
 * outside it (dialogs, menus and toasts are portalled into `<body>`) and client-side navigation,
 * where the root layout — and its `<html lang>` — is not rendered again.
 */
export function DocumentLanguage({ lang }: { lang: string }) {
  useLayoutEffect(() => {
    document.documentElement.lang = lang;
    return () => { document.documentElement.lang = DEFAULT_LANGUAGE; };
  }, [lang]);
  return null;
}
