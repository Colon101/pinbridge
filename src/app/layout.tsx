import type { Metadata, Viewport } from 'next';
import { IBM_Plex_Mono, IBM_Plex_Sans } from 'next/font/google';
import './globals.css';

const plexSans = IBM_Plex_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-plex-sans',
  display: 'swap',
});

const plexMono = IBM_Plex_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-plex-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: {
    default: 'PinBridge — Electronic Component Compatibility & Circuit Checker',
    template: '%s · PinBridge',
  },
  description:
    'Pick real electronic components, wire them into a circuit graph, and catch voltage mismatches, power-budget overloads, logic-level hazards, I2C address collisions, pin shortages and mechanical fit problems before you buy — with one-click bridge fixes.',
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#F7F8FA' },
    { media: '(prefers-color-scheme: dark)', color: '#0D1117' },
  ],
};

// Applies the saved theme (or the OS preference) before first paint to avoid a flash.
// Storage key: 'pinbridge-theme' = 'light' | 'dark'. Toggle by flipping the `dark` class on <html>.
const themeInitScript = `(function(){try{var t=localStorage.getItem('pinbridge-theme');var d=t?t==='dark':window.matchMedia('(prefers-color-scheme: dark)').matches;if(d)document.documentElement.classList.add('dark');}catch(e){}})();`;

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${plexSans.variable} ${plexMono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="min-h-dvh bg-bg font-sans text-ink antialiased">{children}</body>
    </html>
  );
}
