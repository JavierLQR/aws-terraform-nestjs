import type { NextConfig } from "next";

// Exportación estática: `next build` deja la web en out/, lista para servirla desde S3 sin
// servidor. Cache Components y Partial Prefetching no funcionan con export, por eso no están.
const nextConfig: NextConfig = {
  output: "export",
};

export default nextConfig;
