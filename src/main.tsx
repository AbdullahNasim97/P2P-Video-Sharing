import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { SignalingProvider } from './context/SignalingContext'
import { RoomProvider } from './context/RoomContext'
import { InternetProvider } from './context/InternetContext'
import { NotificationProvider } from './context/NotificationContext'
import { ThemeProvider } from './context/ThemeContext'
import { AppErrorBoundary } from './components/AppErrorBoundary'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <ThemeProvider>
        <NotificationProvider>
          <SignalingProvider>
            <RoomProvider>
              <InternetProvider>
                <App />
              </InternetProvider>
            </RoomProvider>
          </SignalingProvider>
        </NotificationProvider>
      </ThemeProvider>
    </AppErrorBoundary>
  </StrictMode>,
)
