/** @type {import('next').NextConfig} */
const nextConfig = {
  // Off: dev double-mount would stop the live audio capture started on the home page.
  reactStrictMode: false,
};

export default nextConfig;
