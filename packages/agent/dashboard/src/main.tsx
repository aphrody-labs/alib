import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { JotaiProvider } from "@/store/provider";
import { ThemeProvider } from "@/components/theme-provider";
import DashboardPage from "@/app";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider defaultTheme="dark">
      <JotaiProvider>
        <TooltipProvider>
          <DashboardPage />
        </TooltipProvider>
      </JotaiProvider>
    </ThemeProvider>
  </StrictMode>,
);
