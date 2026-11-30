import { createTheme } from "@mui/material/styles";

const theme = createTheme({
  palette: {
    primary: {
      main: "#008f89",
      light: "#00b5ad",
      dark: "#00716c",
      contrastText: "#ffffff",
    },
    secondary: {
      main: "#BDBDBD",
      contrastText: "#ffffff",
    },
    background: {
      main: "#f7fbfb",
      default: "#ffffff",
    },
    red: {
      main: "#cc0c0c",
    },
    default: {
      main: "#fffff",
    },
  },
  typography: {
    fontFamily: "Inter, sans-serif",
    h1: {
      fontSize: "2rem",
    },
  },
  components: {
    MuiButton: {
      defaultProps: {
        disableElevation: true,
      },
      styleOverrides: {
        root: {
          boxShadow: "none !important",
          "&:hover": { boxShadow: "none !important" },
          "&:active": { boxShadow: "none !important" },
          "&:focus": { boxShadow: "none !important" },
        },
        contained: {
          boxShadow: "none !important",
          "&:hover": { boxShadow: "none !important" },
        },
        containedPrimary: {
          color: "#ffffff", // ensure white text for primary contained buttons
        },
      },
    },
  },
});

export default theme;
