import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DropLink — Bagikan File dengan Link. Cepat. Aman. Gratis.',
  description: 'Seret & lepas atau tempel file dengan Ctrl+V. Tidak perlu daftar. Kumpulkan filenya, lalu buat link.',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="id">
      <body className="min-h-screen bg-slate-50 text-slate-900 antialiased">
        {children}
      </body>
    </html>
  );
}
