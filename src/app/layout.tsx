import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { ThemeProvider } from "@/components/themes/theme-provider";
import { SonnerToaster } from "@/lib/providers/toaster";
import { accentCss } from "@/lib/theme/accent";


const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Ξ | Your private space",
  description: "Ξ (Xi) — your private space for personal monitoring.",
  openGraph: {
    title: "Ξ | Your private space",
    description: "Your private Ξ space.",
    siteName: "Xi",
    locale: "en_US",
    type: "website",
  },
  twitter: {
    card: "summary",
    title: "Ξ | Your private space",
    description: "Your private Ξ space.",
  },
  icons: { icon: "/xi.svg", apple: "/xi.svg" },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* The active accent (a constant from the config file), before first paint. */}
        <style id="xi-accent" dangerouslySetInnerHTML={{ __html: accentCss() }} />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <ThemeProvider
            attribute="class"
            defaultTheme="system"
            enableSystem
            disableTransitionOnChange
          >
            {children}
            <SonnerToaster />
          </ThemeProvider>
      </body>
    </html>
  );
}
