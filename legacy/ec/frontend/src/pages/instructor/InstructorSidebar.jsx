import { Fragment, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  Drawer,
  IconButton,
  List,
  ListItem,
  ListItemIcon,
  ListItemText,
  Tooltip,
  Typography,
} from "@mui/material";
import EditIcon from "@mui/icons-material/Edit";
import PsychologyIcon from "@mui/icons-material/Psychology";
import GroupIcon from "@mui/icons-material/Group";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ShowChartIcon from "@mui/icons-material/ShowChart";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import { apiGet, apiPut } from "../../utils/apiClient";

const InstructorSidebar = ({ setSelectedComponent, activeExternal, simulation_group_id }) => {
  const navigate = useNavigate();
  const [drawerWidth, setDrawerWidth] = useState(220);
  const [activeRoute, setActiveRoute] = useState(
    activeExternal || "InstructorAnalytics"
  );
  const [accessCode, setAccessCode] = useState("Loading...");
  const [copied, setCopied] = useState(false);
  const [isGenerateCodeDialogOpen, setIsGenerateCodeDialogOpen] = useState(false);
  const isCompact = drawerWidth <= 168;

  useEffect(() => {
    if (activeExternal) setActiveRoute(activeExternal);
  }, [activeExternal]);

  useEffect(() => {
    const fetchCode = async () => {
      if (!simulation_group_id) return;
      try {
        const codeData = await apiGet("instructor/get_access_code", {
          simulation_group_id,
        });
        setAccessCode(codeData.group_access_code || "N/A");
      } catch (error) {
        setAccessCode("Error");
      }
    };

    fetchCode();
  }, [simulation_group_id]);

  const handleMouseMove = (event) => {
    const newWidth = event.clientX;
    if (newWidth >= 144 && newWidth <= 400) {
      setDrawerWidth(newWidth);
    }
  };

  const stopResizing = () => {
    document.removeEventListener("mousemove", handleMouseMove);
    document.removeEventListener("mouseup", stopResizing);
    document.body.style.userSelect = "";
  };

  const startResizing = (event) => {
    event.preventDefault();
    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", stopResizing);
    document.body.style.userSelect = "none";
  };

  const handleNavigation = (component) => {
    if (component === "InstructorAllGroups") {
      navigate("/home");
    } else {
      setSelectedComponent(component);
      setActiveRoute(component);
    }
  };

  const handleCopyAccessCode = async () => {
    try {
      await navigator.clipboard.writeText(accessCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      console.error("Failed to copy:", error);
    }
  };

  const handleGenerateNewCode = async () => {
    try {
      const codeData = await apiPut("instructor/generate_access_code", undefined, {
        simulation_group_id,
      });
      setAccessCode(codeData.access_code);
    } catch (error) {
      console.error("Failed to generate code:", error);
    }
  };

  const handleConfirmGenerateNewCode = async () => {
    setIsGenerateCodeDialogOpen(false);
    await handleGenerateNewCode();
  };

  const navigationItems = [
    {
      text: "Back to All Groups",
      icon: <ArrowBackIcon />,
      route: "InstructorAllGroups",
    },
    {
      text: "Analytics",
      icon: <ShowChartIcon />,
      route: "InstructorAnalytics",
    },
    {
      text: "Prompt Settings",
      icon: <PsychologyIcon />,
      route: "PromptSettings",
    },
    {
      text: "Manage Patients",
      icon: <EditIcon />,
      route: "InstructorEditPatients",
    },
    {
      text: "View Students",
      icon: <GroupIcon />,
      route: "ViewStudents",
    },
  ];

  return (
    <>
      <Drawer
        variant="permanent"
        sx={{
          width: drawerWidth,
          flexShrink: 0,
          [`& .MuiDrawer-paper`]: {
            width: drawerWidth,
            boxSizing: "border-box",
            backgroundColor: "white",
            borderRight: "1px solid #e5e7eb",
            marginTop: "1rem",
            boxShadow:
              "0 1px 3px 0 rgba(0,0,0,0.05), 0 1px 2px -1px rgba(0,0,0,0.05)",
            transition: "width 0.2s ease",
            overflow: "visible",
            paddingTop: "64px",
          },
        }}
      >
        <Box sx={{ px: 1.5, pb: 2 }}>
          <List>
            {navigationItems.map((item, index) => {
              const active = activeRoute === item.route;
              return (
                <Fragment key={item.route}>
                  <Tooltip
                    title={item.text}
                    placement="right"
                    arrow
                    disableHoverListener={!isCompact}
                  >
                    <ListItem
                      button
                      onClick={() => handleNavigation(item.route)}
                      aria-label={item.text}
                      aria-current={active ? "page" : undefined}
                      sx={{
                        position: "relative",
                        display: "flex",
                        justifyContent: isCompact ? "center" : "flex-start",
                        alignItems: "center",
                        my: 0.5,
                        borderRadius: "8px",
                        transition: "all 0.18s ease",
                        backgroundColor: active ? "#edfdfb" : "transparent",
                        boxShadow: active ? "0 0 0 1px #a6ebe5 inset" : "none",
                        "&:hover": {
                          backgroundColor: "#edfdfb",
                          transform: "translateX(2px)",
                          boxShadow: "0 2px 4px -1px rgba(0,0,0,0.05)",
                        },
                        "&:active": { backgroundColor: "#d3f7f4" },
                        "&::before":
                          active && !isCompact
                            ? {
                                content: '""',
                                position: "absolute",
                                left: -6,
                                top: 6,
                                bottom: 6,
                                width: 4,
                                borderRadius: 2,
                                backgroundColor: "#008f89",
                              }
                            : {},
                      }}
                    >
                      <ListItemIcon
                        sx={{
                          display: "flex",
                          justifyContent: "center",
                          alignItems: "center",
                          minWidth: 0,
                          mr: isCompact ? 0 : 2,
                          width: isCompact ? "100%" : "auto",
                          color: active ? "#00716c" : "#008f89",
                        }}
                      >
                        {item.icon}
                      </ListItemIcon>
                      {!isCompact && (
                        <ListItemText
                          primary={item.text}
                          sx={{
                            "& .MuiListItemText-primary": {
                              color: "#374151",
                              fontWeight: active ? 600 : 500,
                              fontSize: "0.875rem",
                            },
                          }}
                        />
                      )}
                    </ListItem>
                  </Tooltip>
                  {index < navigationItems.length - 1 && (
                    <Divider sx={{ mx: 1, my: 1, borderColor: "#f3f4f6" }} />
                  )}
                </Fragment>
              );
            })}
          </List>
          {!isCompact && <Divider sx={{ mx: 1, my: 2, borderColor: "#f3f4f6" }} />}
          {!isCompact && (
            <Box sx={{ px: 2, pb: 2 }}>
              <Typography
                variant="caption"
                sx={{ color: "#6b7280", fontWeight: 500, display: "block", mb: 1 }}
              >
                Access Code
              </Typography>
              <Box
                sx={{
                  display: "flex",
                  alignItems: "center",
                  backgroundColor: "#f9fafb",
                  borderRadius: "8px",
                  padding: "8px 12px",
                  border: "1px solid #e5e7eb",
                }}
              >
                <Typography
                  variant="body2"
                  sx={{
                    fontFamily: "monospace",
                    color: "#00716c",
                    fontWeight: 600,
                    flex: 1,
                    fontSize: "0.875rem",
                  }}
                >
                  {accessCode}
                </Typography>
                <IconButton
                  size="small"
                  onClick={handleCopyAccessCode}
                  aria-label="Copy access code"
                  sx={{
                    color: copied ? "#008f89" : "#6b7280",
                    "&:hover": { backgroundColor: "#edfdfb" },
                  }}
                >
                  <ContentCopyIcon fontSize="small" />
                </IconButton>
              </Box>
              {copied && (
                <Typography
                  variant="caption"
                  sx={{ color: "#008f89", display: "block", mt: 0.5 }}
                >
                  Copied!
                </Typography>
              )}
              <Button
                variant="contained"
                size="small"
                onClick={() => setIsGenerateCodeDialogOpen(true)}
                sx={{
                  mt: 1,
                  backgroundColor: "#008f89",
                  textTransform: "none",
                  fontSize: "0.75rem",
                  borderRadius: "6px",
                  "&:hover": { backgroundColor: "#00716c" },
                }}
              >
                Generate New
              </Button>
            </Box>
          )}
        </Box>
      </Drawer>
      <Dialog
        open={isGenerateCodeDialogOpen}
        onClose={() => setIsGenerateCodeDialogOpen(false)}
        aria-labelledby="regenerate-access-code-title"
        aria-describedby="regenerate-access-code-description"
      >
        <DialogTitle id="regenerate-access-code-title">Regenerate access code?</DialogTitle>
        <DialogContent>
          <DialogContentText id="regenerate-access-code-description">
            Regenerating will invalidate the current access code and issue a new code for everyone who relies on it. The current code will stop working immediately.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setIsGenerateCodeDialogOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={handleConfirmGenerateNewCode}>
            Regenerate
          </Button>
        </DialogActions>
      </Dialog>
      <div
        onMouseDown={startResizing}
        className="w-1 bg-gray-200 hover:bg-emerald-300 cursor-col-resize transition-colors duration-200"
        style={{
          height: "100vh",
          position: "absolute",
          top: 0,
          left: drawerWidth,
        }}
      />
    </>
  );
};

export default InstructorSidebar;
