/** Shared MUI sx objects used across all auth form components. */

export const textFieldSx = {
  mb: 2,
  "& .MuiOutlinedInput-root": {
    borderRadius: "12px",
    backgroundColor: "#f9fafb",
    transition: "all 0.2s ease-in-out",
    "&:hover": { backgroundColor: "#f3f4f6" },
    "&.Mui-focused": {
      backgroundColor: "white",
      boxShadow: "0 0 0 3px rgba(0, 181, 173, 0.14)",
    },
    "& fieldset": { borderColor: "#e5e7eb" },
    "&:hover fieldset": { borderColor: "#00b5ad" },
    "&.Mui-focused fieldset": {
      borderColor: "#00b5ad",
      borderWidth: "2px",
    },
  },
  "& .MuiInputLabel-root": {
    color: "#6b7280",
    "&.Mui-focused": { color: "#008f89" },
  },
};

export const primaryButtonSx = {
  mt: 2,
  mb: 3,
  py: 1.5,
  borderRadius: "8px",
  backgroundColor: "#008f89",
  fontSize: "1rem",
  fontWeight: "600",
  textTransform: "none",
  boxShadow: "none",
  transition: "all 0.2s ease-in-out",
  color: "white",
  fontFamily: "Outfit, sans-serif",
  "&:hover": {
    backgroundColor: "#007f7b",
    transform: "translateY(-1px)",
    boxShadow: "none",
  },
  "&:active": {
    transform: "translateY(0)",
  },
};

export const linkSx = {
  color: "#008f89",
  textDecoration: "none",
  fontWeight: "500",
  transition: "color 0.2s ease-in-out",
  "&:hover": {
    color: "#007f7b",
    textDecoration: "underline",
  },
};

export const formPanelSx = {
  display: "flex",
  justifyContent: "center",
  alignItems: "center",
  height: "100%",
  bgcolor: "white",
  borderRadius: 0,
  boxShadow: "none",
};

export const headingSx = {
  color: "#1f2937",
  fontWeight: "700",
  marginBottom: "28px",
  fontSize: "1.5rem",
  fontFamily: "Outfit, sans-serif",
  textAlign: "center",
};
