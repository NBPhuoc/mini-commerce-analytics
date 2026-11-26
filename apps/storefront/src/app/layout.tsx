import type { Metadata } from 'next';
import './globals.css';
import './cart/cart.css';
import './catalog/catalog.css';

export const metadata: Metadata = {
  title: 'Cửa hàng | Mini Commerce',
  description: 'Không gian mua sắm Mini Commerce',
  referrer: 'no-referrer',
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="vi">
      <body>{children}</body>
    </html>
  );
}
