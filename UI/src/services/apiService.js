/**
 * Servicio de comunicación con el backend de Rafael y Supabase Auth.
 * Gestiona la autenticación, los estados del asistente y el envío de consultas con JWT.
 */

export const ASSISTANT_STATES = {
  IDLE: 'IDLE',
  LISTENING: 'LISTENING',
  THINKING: 'THINKING',
  RESPONDING: 'RESPONDING',
  ERROR: 'ERROR',
};

const DEFAULT_API_URL = 'http://localhost:8000';

class ApiService {
  constructor() {
    this.apiUrl = localStorage.getItem('rafael_api_url') || DEFAULT_API_URL;
    this.currentState = ASSISTANT_STATES.IDLE;
    this.listeners = new Set();
    this.authListeners = new Set();
    this.backendStatusListeners = new Set();
    this.isBackendAvailable = false;
    this.hasCheckedHealth = false;
    this.healthCheckPromise = null;

    // Cargar sesión guardada de localStorage
    this.token = localStorage.getItem('rafael_token') || null;
    try {
      this.user = JSON.parse(localStorage.getItem('rafael_user') || 'null');
    } catch {
      this.user = null;
    }

    this.checkHealth();
  }

  // ==========================================
  // GESTIÓN DE ESTADOS DEL ASISTENTE
  // ==========================================

  subscribeState(callback) {
    this.listeners.add(callback);
    callback(this.currentState);
    return () => this.listeners.delete(callback);
  }

  setState(newState) {
    this.currentState = newState;
    this.listeners.forEach((callback) => {
      try {
        callback(newState);
      } catch (err) {
        console.error('Error notificando cambio de estado:', err);
      }
    });
  }

  getState() {
    return this.currentState;
  }

  // ==========================================
  // CONFIGURACIÓN DE URL DEL BACKEND
  // ==========================================

  getApiUrl() {
    return this.apiUrl;
  }

  setApiUrl(newUrl) {
    this.apiUrl = newUrl.replace(/\/+$/, '');
    localStorage.setItem('rafael_api_url', this.apiUrl);
    this.hasCheckedHealth = false;
    return this.checkHealth({ force: true });
  }

  subscribeBackendStatus(callback) {
    this.backendStatusListeners.add(callback);
    callback(this.isBackendAvailable);
    return () => this.backendStatusListeners.delete(callback);
  }

  setBackendAvailable(available) {
    const nextValue = Boolean(available);
    this.hasCheckedHealth = true;
    if (this.isBackendAvailable !== nextValue) {
      this.isBackendAvailable = nextValue;
      this.backendStatusListeners.forEach((callback) => {
        try {
          callback(nextValue);
        } catch (err) {
          console.error('Error notificando estado del backend:', err);
        }
      });
    }
  }

  /**
   * Ejecuta fetch y actualiza el estado de disponibilidad del backend
   * a partir de la respuesta real o error de red, evitando polling innecesario.
   */
  async fetchWithBackendStatus(url, options = {}) {
    try {
      const response = await fetch(url, options);
      const isGatewayError = response.status >= 502 && response.status <= 504;
      this.setBackendAvailable(!isGatewayError);
      return response;
    } catch (error) {
      this.setBackendAvailable(false);
      throw error;
    }
  }

  async checkHealth({ force = false } = {}) {
    if (!force && this.hasCheckedHealth) {
      return this.isBackendAvailable;
    }
    if (!force && this.healthCheckPromise) {
      return this.healthCheckPromise;
    }

    this.healthCheckPromise = (async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2500);

      try {
        let res = await fetch(`${this.apiUrl}/health`, {
          method: 'GET',
          signal: controller.signal,
        });

        // Solo intentar /api/status si /health respondió 404 (servidor Flask legado)
        if (res.status === 404) {
          res = await fetch(`${this.apiUrl}/api/status`, {
            method: 'GET',
            signal: controller.signal,
          });
        }

        this.setBackendAvailable(res.ok);
        return res.ok;
      } catch {
        this.setBackendAvailable(false);
        return false;
      } finally {
        clearTimeout(timeoutId);
        this.healthCheckPromise = null;
      }
    })();

    return this.healthCheckPromise;
  }

  // ==========================================
  // AUTENTICACIÓN (SUPABASE AUTH)
  // ==========================================

  subscribeAuth(callback) {
    this.authListeners.add(callback);
    callback({
      isAuthenticated: this.isAuthenticated(),
      user: this.user,
      token: this.token,
    });
    return () => this.authListeners.delete(callback);
  }

  notifyAuthChange() {
    const authState = {
      isAuthenticated: this.isAuthenticated(),
      user: this.user,
      token: this.token,
    };
    this.authListeners.forEach((callback) => {
      try {
        callback(authState);
      } catch (err) {
        console.error('Error notificando cambio de auth:', err);
      }
    });
  }

  isAuthenticated() {
    return Boolean(this.token);
  }

  getUser() {
    return this.user;
  }

  getToken() {
    return this.token;
  }

  /**
   * Inicia sesión con email y contraseña contra /auth/login
   */
  async login(email, password) {
    const response = await this.fetchWithBackendStatus(`${this.apiUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email.trim(), password }),
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.detail || 'Error al iniciar sesión.');
    }

    this.token = data.access_token;
    this.user = data.user;

    localStorage.setItem('rafael_token', this.token);
    localStorage.setItem('rafael_user', JSON.stringify(this.user));

    if (data.refresh_token) {
      localStorage.setItem('rafael_refresh_token', data.refresh_token);
    }

    this.notifyAuthChange();
    return { user: this.user, token: this.token };
  }

  /**
   * Registra un nuevo usuario en Supabase Auth contra /auth/signup
   */
  async signup(email, password, userMetadata = {}) {
    const response = await this.fetchWithBackendStatus(`${this.apiUrl}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: email.trim(),
        password,
        user_metadata: userMetadata,
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.detail || 'Error al registrar usuario.');
    }

    // Si la confirmación de email está deshabilitada en Supabase, retorna sesión directa
    if (data.session && data.session.access_token) {
      this.token = data.session.access_token;
      this.user = data.user || data.session.user;

      localStorage.setItem('rafael_token', this.token);
      localStorage.setItem('rafael_user', JSON.stringify(this.user));
      this.notifyAuthChange();
    }

    return data;
  }

  /**
   * Cierra la sesión activa localmente y en el servidor
   */
  async logout() {
    try {
      if (this.token) {
        await this.fetchWithBackendStatus(`${this.apiUrl}/auth/logout`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${this.token}`,
          },
        }).catch(() => null);
      }
    } finally {
      this.token = null;
      this.user = null;
      localStorage.removeItem('rafael_token');
      localStorage.removeItem('rafael_user');
      localStorage.removeItem('rafael_refresh_token');
      this.notifyAuthChange();
    }
  }

  // ==========================================
  // MENSAJES Y CONSULTAS CON IA (RAFAEL)
  // ==========================================

  /**
   * Obtiene las conversaciones del usuario autenticado desde Supabase.
   */
  async getConversations(limit = 20, offset = 0) {
    if (!this.isAuthenticated()) {
      return [];
    }

    const response = await this.fetchWithBackendStatus(
      `${this.apiUrl}/conversations?limit=${limit}&offset=${offset}`,
      {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${this.token}`,
        },
      }
    );

    if (response.status === 401) {
      this.logout();
      throw new Error('Tu sesión ha expirado. Por favor, inicia sesión de nuevo.');
    }

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(errData.detail || 'Error al obtener conversaciones.');
    }

    return await response.json();
  }

  /**
   * Obtiene los mensajes de una conversación específica en orden cronológico.
   */
  async getConversationMessages(conversationId, limit = 100, offset = 0) {
    if (!this.isAuthenticated() || !conversationId) {
      return [];
    }

    const response = await this.fetchWithBackendStatus(
      `${this.apiUrl}/conversations/${conversationId}/messages?limit=${limit}&offset=${offset}`,
      {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${this.token}`,
        },
      }
    );

    if (response.status === 401) {
      this.logout();
      throw new Error('Tu sesión ha expirado. Por favor, inicia sesión de nuevo.');
    }

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(errData.detail || 'Error al cargar mensajes.');
    }

    return await response.json();
  }

  /**
   * Envía un mensaje a Rafael en el backend usando el token JWT del usuario.
   */
  async sendMessage(text, sessionId = null) {
    if (!this.isAuthenticated()) {
      throw new Error('Debes iniciar sesión para comunicarte con Rafael.');
    }

    // 1. Estado LISTENING
    this.setState(ASSISTANT_STATES.LISTENING);
    await new Promise((resolve) => setTimeout(resolve, 200));

    // 2. Estado THINKING
    this.setState(ASSISTANT_STATES.THINKING);

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 60000); // 60s para inferencia LLM y herramientas

      const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.token}`,
      };

      const payload = {
        message: text,
      };
      if (sessionId) {
        payload.conversation_id = sessionId;
      }

      // Probar primero el endpoint /chat de FastAPI
      let response = await this.fetchWithBackendStatus(`${this.apiUrl}/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      // Si el endpoint no existe (404), intentar ruta alternativa /api/chat
      if (response.status === 404) {
        response = await this.fetchWithBackendStatus(`${this.apiUrl}/api/chat`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ message: text, session_id: sessionId || 'web_user' }),
          signal: controller.signal,
        });
      }

      clearTimeout(timeoutId);

      if (response.status === 401) {
        // Token expirado o revocado
        this.logout();
        throw new Error('Tu sesión ha expirado. Por favor, inicia sesión de nuevo.');
      }

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.detail || `HTTP ${response.status}: ${response.statusText}`);
      }

      const data = await response.json();
      const aiResponse = data.response || data.assistant_message?.content || data.mensaje;

      if (!aiResponse) {
        throw new Error('Respuesta vacía recibida de Rafael');
      }

      // 3. Estado RESPONDING
      this.setState(ASSISTANT_STATES.RESPONDING);

      const animDuration = Math.min(Math.max(aiResponse.length * 15, 1500), 4000);
      setTimeout(() => {
        this.setState(ASSISTANT_STATES.IDLE);
      }, animDuration);

      return {
        text: aiResponse,
        tool: data.tool || data.assistant_message?.tool_used || null,
        conversationId: data.conversation_id || null,
      };
    } catch (error) {
      console.warn('[ApiService] Error al consultar a Rafael:', error.message);

      // Estado ERROR
      this.setState(ASSISTANT_STATES.ERROR);
      setTimeout(() => {
        this.setState(ASSISTANT_STATES.IDLE);
      }, 3000);

      throw error;
    }
  }

  triggerStateManual(stateName) {
    if (ASSISTANT_STATES[stateName]) {
      this.setState(ASSISTANT_STATES[stateName]);
    }
  }
}

export const apiService = new ApiService();
