import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Vinxa Web — Live AI meeting assistant",
  description:
    "Open a tab. Start talking. Vinxa Web records from your microphone or a shared meeting tab, streams live transcription, and produces shareable notes the moment the call ends.",
};

const THEME_INIT_SCRIPT = `try{if(localStorage.getItem('vinxa-theme')==='dark'){document.documentElement.classList.add('dark')}}catch(e){}`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-screen bg-canvas font-sans text-ink antialiased dark:bg-[#101613] dark:text-slate-100">
        {children}
      </body>
    </html>
  );
}
