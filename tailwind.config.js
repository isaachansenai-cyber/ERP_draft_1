/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Brand colors from the logo, shared with the public website (site/src/theme/palette.ts).
        charcoal: '#1C1A19',
        cream: '#F1E5C6',
        paper: '#FBF6EA',
        // The ERP's accent color is brick, from the logo. The app's classes say "emerald",
        // so remapping that scale here re-colors every button, tab and highlight at once.
        // Success messages and "good" badges use Tailwind's green instead (components/ui.tsx).
        emerald: {
          50: '#FBF1EC',
          100: '#F5DED4',
          200: '#EBBFAE',
          300: '#DD9984',
          400: '#CC6E54',
          500: '#B9503A',
          600: '#A9432C',
          700: '#A83B25',
          800: '#96301C',
          900: '#78251A',
          950: '#4A170F',
        },
      },
    },
  },
  plugins: [],
};
