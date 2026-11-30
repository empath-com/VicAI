import DescriptionIcon from "@mui/icons-material/Description";
import InfoIcon from "@mui/icons-material/Info";
import LogoutIcon from "@mui/icons-material/Logout";
import PsychologyIcon from "@mui/icons-material/Psychology";
import { titleCase } from "../../utils/textFormatting";

const SIMULATED_ROLE = import.meta.env.VITE_SIMULATED_ROLE || "patient";

const ChatTopBar = ({
  patient,
  session,
  empathyEnabled,
  isEmpathyLoading,
  onEmpathyCoachOpen,
  onNotesOpen,
  onPatientInfoOpen,
  handleSignOut,
}) => {
  const roleLabel = SIMULATED_ROLE.charAt(0).toUpperCase() + SIMULATED_ROLE.slice(1);
  return (
    <div className="bg-white border-b border-gray-200 px-4 py-3 sm:px-6 sm:py-4 flex items-center justify-between gap-3">
      <div className="flex items-center space-x-3">
        <div className="w-10 h-10 bg-emerald-100 rounded-full flex items-center justify-center">
          <svg
            className="w-6 h-6 text-emerald-600"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
            />
          </svg>
        </div>
        <div style={{ textAlign: "left" }} className="flex flex-col">
          <h1 className="text-lg font-semibold text-gray-900 sm:text-xl">AI {roleLabel}</h1>
          <p className="text-sm text-gray-500 truncate max-w-48 sm:max-w-none">
            {patient ? titleCase(patient.patient_name) : "Interactive simulation"}
            {session?.session_name ? ` · ${session.session_name}` : ""}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-1 sm:gap-2">
        {empathyEnabled && (
          <button
            onClick={onEmpathyCoachOpen}
            disabled={isEmpathyLoading}
            aria-label="Open Empathy Coach"
            title="Empathy Coach"
            className="p-2 text-gray-600 hover:text-emerald-700 hover:bg-emerald-50 rounded-lg transition-colors disabled:opacity-50"
          >
            <PsychologyIcon className="w-5 h-5" />
          </button>
        )}
        <button
          onClick={onNotesOpen}
          aria-label="Open notes"
          title="Notes"
          className="p-2 text-gray-600 hover:text-emerald-700 hover:bg-emerald-50 rounded-lg transition-colors"
        >
          <DescriptionIcon className="w-5 h-5" />
        </button>
        <button
          onClick={onPatientInfoOpen}
          aria-label="Open patient information"
          title="Patient information"
          className="p-2 text-gray-600 hover:text-emerald-700 hover:bg-emerald-50 rounded-lg transition-colors"
        >
          <InfoIcon className="w-5 h-5" />
        </button>
        <button
          onClick={handleSignOut}
          aria-label="Sign out"
          title="Sign out"
          className="p-2 text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
        >
          <LogoutIcon className="w-5 h-5" />
        </button>
      </div>
    </div>
  );
};

export default ChatTopBar;
