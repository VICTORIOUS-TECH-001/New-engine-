/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: '#070d1c',
        panel: '#0e1728',
        line: '#22314a',
        electric: '#287bff',
        mint: '#31e69a',
      },
    },
  },
  plugins: [],
};
