import { Link, Navigate, Route, Routes, useLocation, useParams } from 'react-router';
import { EmptyState } from '@readysetcloud/ui';
import { AuthProvider } from '@readysetcloud/ui/auth';
import type { ApiClient } from './api/client';
import { ForgotPasswordPage, LoginPage, SignUpPage } from './auth/AuthScreens';
import { RequireSignIn } from './auth/RequireSignIn';
import { AppLayout } from './layout/AppLayout';
import { GitHubSettingsPage } from './pages/GitHubSettingsPage';
import { AssistantKeysPage } from './pages/AssistantKeysPage';
import { ConnectPage } from './pages/ConnectPage';
import { InstallationsPage } from './pages/InstallationsPage';
import { GitHubCallbackPage } from './pages/GitHubCallbackPage';
import { AgentKeysPage } from './pages/AgentKeysPage';
import { RoutinesPage } from './pages/RoutinesPage';
import { BenchmarkKeysPage } from './pages/BenchmarkKeysPage';
import { SubscriptionsPage } from './pages/NativeClaudePage';
import { WorkflowPage } from './pages/WorkflowPage';
import { JobPage } from './pages/JobPage';
import { AdminPage } from './pages/AdminPage';
import { AdminTenantPage } from './pages/AdminTenantPage';
import { ConfigHistoryPage } from './pages/ConfigHistoryPage';
import { ConfigPage } from './pages/ConfigPage';
import { InstallationPage } from './pages/InstallationPage';
import { InsightsPage } from './pages/InsightsPage';
import { TelemetryPage } from './pages/TelemetryPage';

function NotFoundPage() {
  return (
    <EmptyState
      title="Page not found"
      description="There is nothing at this address."
      action={
        <Link className="auth-link" to="/">
          Back to Updraft
        </Link>
      }
    />
  );
}

/** The route table. The router is supplied by the caller (main.tsx, tests); tests can pass a fake API. */
export function App({ api }: { api?: ApiClient }) {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/signup" element={<SignUpPage />} />
        <Route path="/signup/confirm" element={<SignUpPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/connect" element={<RequireSignIn><ConnectPage api={api} /></RequireSignIn>} />
        <Route
          element={
            <RequireSignIn>
              <AppLayout api={api} />
            </RequireSignIn>
          }
        >
          <Route index element={<InstallationsPage home />} />
          <Route path="installations" element={<InstallationsPage />} />
          <Route path="settings/github" element={<GitHubSettingsPage api={api} />} />
          <Route path="settings/assistant-keys" element={<AssistantKeysPage api={api} />} />
          <Route path="github/callback" element={<GitHubCallbackPage api={api} />} />
          <Route path="installations/:id" element={<InstallationPage api={api} />} />
          <Route path="installations/:id/insights" element={<InsightsPage api={api} />} />
          <Route path="installations/:id/telemetry" element={<TelemetryPage api={api} />} />
          <Route path="installations/:id/jobs/:jobId" element={<JobPage api={api} />} />
          <Route path="installations/:id/workflows/:workflowId" element={<WorkflowPage api={api} />} />
          <Route path="installations/:id/keys" element={<AgentKeysPage api={api} />} />
          <Route path="installations/:id/routines" element={<RoutinesPage api={api} />} />
          <Route path="installations/:id/benchmark-keys" element={<BenchmarkKeysPage api={api} />} />
          <Route path="installations/:id/subscriptions" element={<SubscriptionsPage api={api} />} />
          <Route path="installations/:id/claude" element={<SubscriptionsRedirect />} />
          <Route path="installations/:id/codex" element={<SubscriptionsRedirect />} />
          <Route path="installations/:id/config" element={<ConfigPage api={api} />} />
          <Route path="installations/:id/config/history" element={<ConfigHistoryPage api={api} />} />
          <Route path="admin" element={<AdminPage api={api} />} />
          <Route path="admin/tenants/:id" element={<AdminTenantPage api={api} />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </AuthProvider>
  );
}

/** The Claude and ChatGPT pages became one Subscriptions page (#123): old links keep their `?request=` and entry state. */
function SubscriptionsRedirect() {
  const { id } = useParams();
  const { search, state } = useLocation();
  return <Navigate replace to={{ pathname: `/installations/${id}/subscriptions`, search }} state={state} />;
}
