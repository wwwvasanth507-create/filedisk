/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        border: 'hsl(217 32% 17%)',
        background: 'hsl(222 47% 7%)',
        foreground: 'hsl(210 40% 98%)',
        card: 'hsl(222 47% 10%)',
        muted: 'hsl(217 32% 15%)',
        primary: {
          DEFAULT: 'hsl(217 91% 60%)',
          foreground: '#ffffff',
        },
      },
    },
  },
  plugins: [],
};
