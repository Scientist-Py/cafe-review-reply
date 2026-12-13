/** @type {import('tailwindcss').Config} */
export default {
  content: ['./client/index.html', './client/src/**/*.{ts,tsx}'],
  theme: { extend: { colors: { ink: '#161616', canvas: '#f6f5f1', gold: '#b28a45', line: '#e7e4dd' } } },
  plugins: []
};
