import React, { useState, useEffect, useRef } from 'react';
import { Lock, Mail, UserPlus, LogIn } from 'lucide-react';

export default function AuthForm({ onLoginSuccess }) {
  const [isLogin, setIsLogin] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const googleBtnRef = useRef(null);

  const API_BASE_URL = (import.meta.env.VITE_API_URL || 'https://inkpdf-api.madoda.workers.dev').replace(/\/$/, '');
  const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID;
  const APPLE_CLIENT_ID = import.meta.env.VITE_APPLE_CLIENT_ID;
  const APPLE_REDIRECT_URI = import.meta.env.VITE_APPLE_REDIRECT_URI || window.location.origin;

  const handleAuthSuccess = (data) => {
    localStorage.setItem('inkpdf_token', data.token);
    localStorage.setItem('inkpdf_user', JSON.stringify(data.user));

    if (onLoginSuccess) {
      onLoginSuccess(data.user);
    }
  };

  useEffect(() => {
    if (!GOOGLE_CLIENT_ID || !googleBtnRef.current) return;

    const existing = document.getElementById('google-gsi-script');
    const initGoogle = () => {
      if (!window.google?.accounts?.id || !googleBtnRef.current) return;
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: async (response) => {
          setLoading(true);
          setError('');
          try {
            const res = await fetch(`${API_BASE_URL}/api/auth/google`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ credential: response.credential }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Google sign-in failed');
            handleAuthSuccess(data);
          } catch (err) {
            setError(err.message);
          } finally {
            setLoading(false);
          }
        },
      });
      window.google.accounts.id.renderButton(googleBtnRef.current, {
        theme: 'outline',
        size: 'large',
        width: 384,
        text: isLogin ? 'signin_with' : 'signup_with',
      });
    };

    if (window.google?.accounts?.id) {
      initGoogle();
      return;
    }

    if (!existing) {
      const script = document.createElement('script');
      script.id = 'google-gsi-script';
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = initGoogle;
      document.body.appendChild(script);
    } else {
      existing.addEventListener('load', initGoogle);
      return () => existing.removeEventListener('load', initGoogle);
    }
  }, [isLogin, GOOGLE_CLIENT_ID, API_BASE_URL]);

  useEffect(() => {
    if (!APPLE_CLIENT_ID) return;
    if (document.getElementById('appleid-script')) return;
    const script = document.createElement('script');
    script.id = 'appleid-script';
    script.src = 'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js';
    script.async = true;
    script.defer = true;
    document.body.appendChild(script);
  }, [APPLE_CLIENT_ID]);

  const handleAppleSignIn = async () => {
    if (!APPLE_CLIENT_ID || !window.AppleID?.auth) {
      setError('Apple Sign-In is not configured yet.');
      return;
    }

    setLoading(true);
    setError('');
    try {
      window.AppleID.auth.init({
        clientId: APPLE_CLIENT_ID,
        scope: 'name email',
        redirectURI: APPLE_REDIRECT_URI,
        usePopup: true,
      });

      const response = await window.AppleID.auth.signIn();
      const idToken = response?.authorization?.id_token;
      const res = await fetch(`${API_BASE_URL}/api/auth/apple`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken,
          user: response?.user,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Apple sign-in failed');
      handleAuthSuccess(data);
    } catch (err) {
      if (err?.error !== 'popup_closed_by_user') {
        setError(err?.message || 'Apple sign-in failed');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    const endpoint = isLogin ? '/api/auth/login' : '/api/auth/register';

    try {
      const res = await fetch(`${API_BASE_URL}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Authentication failed');
      }

      handleAuthSuccess(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col items-center justify-center p-8 bg-[#fdfbf7] rounded-2xl border border-slate-200 text-slate-900 w-full max-w-md mx-auto shadow-xl">
      <div className="mb-6 text-center">
        <h2 className="text-2xl font-bold text-indigo-600">
          {isLogin ? 'Welcome Back to InkPDF' : 'Create Your InkPDF Account'}
        </h2>
        <p className="text-sm text-slate-600 mt-1">
          {isLogin
            ? 'Access your ZAR billing and client-side PDF tools'
            : 'Join South Africa’s high-performance PDF SaaS platform'}
        </p>
      </div>

      {error && (
        <div className="w-full mb-4 p-3 bg-red-50 border border-red-200 text-red-600 text-sm rounded-lg">
          {error}
        </div>
      )}

      {(GOOGLE_CLIENT_ID || APPLE_CLIENT_ID) && (
        <div className="w-full space-y-3 mb-4">
          {GOOGLE_CLIENT_ID && (
            <div ref={googleBtnRef} className="w-full flex justify-center min-h-[40px]" />
          )}

          {APPLE_CLIENT_ID && (
            <button
              type="button"
              disabled={loading}
              onClick={handleAppleSignIn}
              className="w-full py-2.5 px-4 rounded-lg bg-black hover:bg-neutral-800 disabled:opacity-50 text-white text-sm font-semibold flex items-center justify-center gap-2 transition shadow-sm"
            >
              <span>{isLogin ? 'Sign in with Apple' : 'Sign up with Apple'}</span>
            </button>
          )}

          <div className="relative flex items-center justify-center pt-2">
            <div className="border-t border-slate-200 w-full" />
            <span className="bg-[#fdfbf7] px-3 text-xs text-slate-400 uppercase tracking-wider">or</span>
            <div className="border-t border-slate-200 w-full" />
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="w-full space-y-4">
        <div>
          <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500 mb-1">
            Email Address
          </label>
          <div className="relative">
            <Mail className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@domain.co.za"
              className="w-full pl-10 pr-3 py-2 bg-white border border-slate-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-indigo-600 focus:ring-1 focus:ring-indigo-600 transition"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500 mb-1">
            Password
          </label>
          <div className="relative">
            <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="w-full pl-10 pr-3 py-2 bg-white border border-slate-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-indigo-600 focus:ring-1 focus:ring-indigo-600 transition"
            />
          </div>
        </div>

        <button
          type="submit"
          disabled={loading}
          className="w-full flex items-center justify-center gap-2 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold rounded-lg transition shadow-md shadow-indigo-600/20"
        >
          {loading ? (
            <span>Processing...</span>
          ) : isLogin ? (
            <>
              <LogIn className="w-4 h-4" /> <span>Sign In</span>
            </>
          ) : (
            <>
              <UserPlus className="w-4 h-4" /> <span>Create Account</span>
            </>
          )}
        </button>
      </form>

      <div className="mt-6 text-center text-sm text-slate-600">
        {isLogin ? "Don't have an account? " : "Already have an account? "}
        <button
          onClick={() => setIsLogin(!isLogin)}
          className="text-indigo-600 hover:underline font-semibold"
        >
          {isLogin ? 'Sign up' : 'Log in'}
        </button>
      </div>
    </div>
  );
}