/** @type {import('tailwindcss').Config} */

export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        emerald: {
          50: "#edfdfb",
          100: "#d3f7f4",
          200: "#a6ebe5",
          300: "#6edbd3",
          400: "#31c7c0",
          500: "#00b5ad",
          600: "#008f89",
          700: "#00716c",
          800: "#075a56",
          900: "#074a47",
        },
      },
      fontFamily: {
        roboto: ['Roboto','ui-sans-serif', 'system-ui'],
        inter: ['Inter','ui-sans-serif', 'system-ui']
      },
    },
  },
  plugins: [],
}
