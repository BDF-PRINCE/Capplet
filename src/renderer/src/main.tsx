import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import SettingsApp from './SettingsApp'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root element')

const kind = new URLSearchParams(window.location.search).get('window')

createRoot(root).render(
  <StrictMode>{kind === 'settings' ? <SettingsApp /> : <App />}</StrictMode>
)
