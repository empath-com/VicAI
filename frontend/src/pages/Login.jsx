import "./LoginStyles.css";
import { Grid, CssBaseline, Typography } from "@mui/material";
import { ToastContainer } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";
import PageContainer from "./Container";
import { ThemeProvider } from "@mui/material/styles";
import theme from "../Theme";

import useAuthFlow from "./auth/useAuthFlow";
import LoginForm from "./auth/LoginForm";
import SignUpForm from "./auth/SignUpForm";
import ConfirmSignUpForm from "./auth/ConfirmSignUpForm";
import ForgotPasswordForm from "./auth/ForgotPasswordForm";
import NewPasswordForm from "./auth/NewPasswordForm";

export const Login = () => {
  const auth = useAuthFlow();

  const renderForm = () => {
    if (auth.loading) return null;

    switch (auth.authStep) {
      case "signup":
        return (
          <SignUpForm
            username={auth.username}
            setUsername={auth.setUsername}
            password={auth.password}
            setPassword={auth.setPassword}
            confirmPassword={auth.confirmPassword}
            setConfirmPassword={auth.setConfirmPassword}
            firstName={auth.firstName}
            setFirstName={auth.setFirstName}
            lastName={auth.lastName}
            setLastName={auth.setLastName}
            onSubmit={auth.handleSignUp}
            onBackToLogin={() => auth.goTo("login")}
          />
        );
      case "newPassword":
        return (
          <NewPasswordForm
            passwordError={auth.passwordError}
            onSubmit={auth.handleNewUserPassword}
          />
        );
      case "confirmSignup":
        return (
          <ConfirmSignUpForm
            confirmationError={auth.confirmationError}
            onSubmit={auth.handleConfirmSignUp}
            onResendCode={auth.resendConfirmationCode}
          />
        );
      case "forgotPassword":
        return (
          <ForgotPasswordForm
            username={auth.username}
            setUsername={auth.setUsername}
            confirmationCode={auth.confirmationCode}
            setConfirmationCode={auth.setConfirmationCode}
            newPasswordValue={auth.newPasswordValue}
            setNewPasswordValue={auth.setNewPasswordValue}
            resetStep={auth.resetStep}
            message={auth.message}
            error={auth.error}
            onSendResetCode={auth.handleResetPassword}
            onConfirmReset={auth.handleConfirmResetPassword}
            onBackToLogin={() => {
              auth.goTo("login");
              auth.setResetStep("requestReset");
            }}
          />
        );
      case "login":
      default:
        return (
          <LoginForm
            username={auth.username}
            setUsername={auth.setUsername}
            password={auth.password}
            setPassword={auth.setPassword}
            onSubmit={auth.handleSignIn}
            onForgotPassword={() => auth.goTo("forgotPassword")}
            onCreateAccount={() => auth.goTo("signup")}
          />
        );
    }
  };

  return (
    <ThemeProvider theme={theme}>
      <PageContainer>
        <Grid container component="main" sx={{ height: "100vh", bgcolor: "#ffffff" }}>
          <CssBaseline />
          <Grid
            item
            xs={false}
            sm={5}
            md={6}
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              backgroundImage:
                'linear-gradient(rgba(255, 255, 255, 0.72), rgba(255, 255, 255, 0.72)), url("/cover photo_v2.jpeg")',
              backgroundPosition: "center",
              backgroundRepeat: "no-repeat",
              backgroundSize: "cover",
            }}
          >
            <div className="fadeInLeft" style={{ width: "100%", maxWidth: "720px" }}>
              <div
                style={{
                  margin: "0 8%",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-start",
                }}
              >
                <Typography
                  variant="h3"
                  sx={{
                    color: "#007f7b",
                    fontWeight: "700",
                    fontSize: { sm: "2.25rem", md: "3rem" },
                    lineHeight: "1.1",
                    marginBottom: "4px",
                    fontFamily: "Outfit, sans-serif",
                  }}
                >
                  Virtual Care Interactions
                </Typography>
                <Typography
                  variant="h4"
                  sx={{
                    color: "#ffffff",
                    fontWeight: "400",
                    fontSize: { sm: "1.5rem", md: "2rem" },
                    lineHeight: "1.2",
                    marginTop: "4px",
                    padding: "6px 36px",
                    backgroundColor: "#00b5ad",
                    fontFamily: "Outfit, sans-serif",
                  }}
                  className="fadeInLeftDelay"
                >
                  With Empathetic Communication
                </Typography>
              </div>
            </div>
          </Grid>
          {renderForm()}
        </Grid>
      </PageContainer>
      <ToastContainer
        position="top-center"
        autoClose={5000}
        hideProgressBar={false}
        newestOnTop={false}
        closeOnClick
        rtl={false}
        pauseOnFocusLoss
        draggable
        pauseOnHover
        theme="colored"
      />
    </ThemeProvider>
  );
};

export default Login;
