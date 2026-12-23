const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chessmate', Object.freeze({
  health: () => ipcRenderer.invoke('backend:health'),
  analyzePosition: (fen, depth) => ipcRenderer.invoke('backend:analyze-position', { fen, depth }),
  games: Object.freeze({
    list: () => ipcRenderer.invoke('games:list'),
    load: (gameId) => ipcRenderer.invoke('games:load', gameId),
    save: (game) => ipcRenderer.invoke('games:save', game),
    rename: (gameId, name) => ipcRenderer.invoke('games:rename', gameId, name),
    remove: (gameId) => ipcRenderer.invoke('games:delete', gameId)
  }),
  settings: Object.freeze({ get: () => ipcRenderer.invoke('settings:get'), save: (settings) => ipcRenderer.invoke('settings:save', settings) }),
  coach: Object.freeze({ status: () => ipcRenderer.invoke('coach:status'), explain: (request) => ipcRenderer.invoke('coach:explain', request) }),
  auth: Object.freeze({
    capabilities: () => ipcRenderer.invoke('auth:capabilities'),
    providers: () => ipcRenderer.invoke('auth:providers'),
    register: (request) => ipcRenderer.invoke('auth:register', request),
    login: (request) => ipcRenderer.invoke('auth:login', request),
    me: () => ipcRenderer.invoke('auth:me'),
    logout: () => ipcRenderer.invoke('auth:logout'),
    verifyEmail: (request) => ipcRenderer.invoke('auth:verify-email', request),
    requestEmailOtp: (email) => ipcRenderer.invoke('auth:request-email-otp', email),
    resendEmailVerification: (email) => ipcRenderer.invoke('auth:resend-email-verification', email),
    requestPasswordReset: (email) => ipcRenderer.invoke('auth:request-password-reset', email),
    resetPassword: (request) => ipcRenderer.invoke('auth:reset-password', request),
    requestMobileOtp: (request) => ipcRenderer.invoke('auth:request-mobile-otp', request),
    verifyMobileOtp: (request) => ipcRenderer.invoke('auth:verify-mobile-otp', request),
    updateProfile: (request) => ipcRenderer.invoke('auth:update-profile', request),
    changePassword: (request) => ipcRenderer.invoke('auth:change-password', request),
  }),
  dashboard: Object.freeze({ get: (filters) => ipcRenderer.invoke('dashboard:get', filters) }),
  training: Object.freeze({
    get: () => ipcRenderer.invoke('training:get'),
    refreshRecommendations: () => ipcRenderer.invoke('training:refresh'),
    setRecommendationStatus: (id, status) => ipcRenderer.invoke('training:recommendation-status', id, status),
    saveAttempt: (attempt) => ipcRenderer.invoke('training:attempt', attempt)
  })
}));
