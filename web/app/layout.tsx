import type { Metadata } from "next";

import "./globals.css";

export const metadata: Metadata = {
  title: "Importador de CSV",
  description: "Sube un CSV de productos y mira cómo se importa",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="es">
      <body>{children}</body>
    </html>
  );
}
