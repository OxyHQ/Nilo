/// <reference types="nativewind/types" />

// A bare `import './global.css'` is checked since TypeScript 6. Metro handles the
// file; this only tells the compiler the import is allowed.
declare module '*.css';

// app-preset ships this module as plain JavaScript, with no declarations.
declare module '@oxy.so/app-preset/nativewind-theme' {
  import type { ReactNode } from 'react';

  export function BloomNativeWindTheme(props: { children?: ReactNode }): ReactNode;
}
