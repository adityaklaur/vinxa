import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: "class",
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        brand: {
          DEFAULT: "#1d7347",
          dark: "#155a38",
          deeper: "#0f4a2c",
          light: "#e7f2ec",
          soft: "#f0f7f2",
        },
        canvas: "#f7f6f2",
        ink: "#1c2420",
      },
      fontFamily: {
        sans: [
          "Inter",
          "ui-sans-serif",
          "system-ui",
          "-apple-system",
          "Segoe UI",
          "Roboto",
          "sans-serif",
        ],
      },
      boxShadow: {
        card: "0 1px 2px rgba(16, 24, 20, 0.06), 0 4px 16px rgba(16, 24, 20, 0.06)",
      },
    },
  },
  plugins: [],
};

export default config;
