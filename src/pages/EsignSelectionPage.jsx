import { useState, useEffect, useRef } from 'react';
import { useParams, useSearchParams, useNavigate } from 'react-router-dom';
import api, { fetchAccount } from '../services/api';
import { AlertCircle, FileText, ArrowRight, RefreshCw, Loader2, Download } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import PageShell from '../components/ui/PageShell';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import aionionLogo from '../assets/aionion-logo.png';

// Statuses where the signing has started and the portal must keep checking.
const IN_PROGRESS = new Set(['pending', 'sign_initiated']);

export default function EsignSelectionPage() {
  const { clientId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { account, updateAccount } = useAuth();

  const operationId = searchParams.get('operation_id');
  const [requirements, setRequirements] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [signingForm, setSigningForm] = useState(null);
  const [previewUrls, setPreviewUrls] = useState({});
  const [previewErrors, setPreviewErrors] = useState({});
  const [redirectSeconds, setRedirectSeconds] = useState(8);
  // Operation status as the server sees it now (requirements refresh), so the
  // thank-you appears as soon as the request is in review.
  const [liveOperationStatus, setLiveOperationStatus] = useState(null);

  const allSigned = requirements.length > 0 && requirements.every((r) => r.status === 'sign_complete');
  const EXTERNAL_REDIRECT_URL = 'https://www.aionioncapital.com/';

  // Keeps the shared account (gating flags like Personal's DigiLocker gate,
  // operation status, pending changes) in sync with this operation's e-Sign
  // progress. Without this, a section that should unlock the moment its
  // e-Sign completes (e.g. Bank/Nominee/DDPI right after Personal Details is
  // signed) stays locked in the UI until the client logs out and back in —
  // the account object otherwise only ever updates via explicit API calls.
  const refreshAccount = async () => {
    try {
      const { data } = await fetchAccount(clientId);
      if (data?.data) updateAccount(data.data);
    } catch (_err) {
      // Non-fatal — the eSign requirements below are the primary data for this page.
    }
  };

  // `silent` refreshes (the 5s status polling) must not swap the whole page for
  // the loading spinner — that made the screen blink every few seconds — and
  // must not replace `requirements` with an identical array, which would
  // re-trigger the preview downloads below for nothing.
  const fetchRequirements = async ({ silent = false } = {}) => {
    try {
      if (!silent) setLoading(true);
      const res = await api.get(`/client/${clientId}/esign/requirements?operation_id=${operationId}`);
      setRequirements((prev) => (JSON.stringify(prev) === JSON.stringify(res.data.requirements) ? prev : res.data.requirements));
      if (res.data.operationStatus) setLiveOperationStatus(res.data.operationStatus);
      setError(null);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load eSign requirements');
    } finally {
      setLoading(false);
    }
    await refreshAccount();
  };

  useEffect(() => {
    if (clientId && operationId) {
      fetchRequirements();
    }
  }, [clientId, operationId]);

  // Refetch on every `requirements` change, not just once per form_type —
  // the assembled package can change after the first preview was cached
  // (e.g. a personal-details edit, or a DDPI/nominee change lands on this
  // operation, or the user hits "Refresh Status").
  useEffect(() => {
    // A pending form shows no inline preview (only signed/unsigned states do).
    const toFetch = requirements.filter((req) => req.status !== 'sign_complete' && !IN_PROGRESS.has(req.status));
    toFetch.forEach(async (req) => {
      // Drop the previous preview (if any) the moment a refresh starts, so
      // the UI falls back to "Loading preview…" instead of ever silently
      // showing a blob that no longer matches the current data — that stale
      // blob is exactly what made a fresh change look like it "didn't fetch".
      setPreviewUrls((prev) => {
        if (!prev[req.form_type]) return prev;
        URL.revokeObjectURL(prev[req.form_type]);
        const next = { ...prev };
        delete next[req.form_type];
        return next;
      });
      setPreviewErrors((prev) => ({ ...prev, [req.form_type]: null }));
      try {
        const res = await api.get(`/client/${clientId}/esign/${req.form_type}/preview?operation_id=${operationId}`, {
          responseType: 'blob',
        });
        // A preview too large for Lambda comes back as JSON with a presigned
        // S3 URL instead of the PDF itself.
        let url;
        if (res.data.type && res.data.type.includes('application/json')) {
          const body = JSON.parse(await res.data.text());
          if (!body.preview_url) throw new Error(body.message || 'Preview unavailable');
          url = body.preview_url;
        } else {
          url = URL.createObjectURL(res.data);
        }
        setPreviewUrls((prev) => {
          if (prev[req.form_type]) URL.revokeObjectURL(prev[req.form_type]);
          return { ...prev, [req.form_type]: url };
        });
      } catch (err) {
        // Preview is a convenience — the sign flow still works without it —
        // but show the server's reason instead of spinning forever. With
        // responseType 'blob' the error body is a Blob too.
        console.error(`Failed to load preview for ${req.form_type}:`, err);
        let message = err.message || 'Preview unavailable';
        try {
          const data = err.response?.data;
          const body = data instanceof Blob ? JSON.parse(await data.text()) : data;
          if (body?.message) message = body.message;
        } catch { /* non-JSON error body */ }
        setPreviewErrors((prev) => ({ ...prev, [req.form_type]: message }));
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requirements]);

  // Revoke every blob URL on unmount. Reads via a ref (not `previewUrls`
  // directly) because this effect's cleanup only ever runs once, at unmount —
  // closing over `previewUrls` directly would capture its value from the
  // very first render (always {}) and revoke nothing.
  const previewUrlsRef = useRef(previewUrls);
  useEffect(() => { previewUrlsRef.current = previewUrls; }, [previewUrls]);
  useEffect(() => {
    return () => {
      Object.values(previewUrlsRef.current).forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  // Setu records the signer's location in the signed audit trail, so a real
  // location is always sent — never a hardcoded default. The browser's own
  // location is used first (precise). If the browser can't or won't provide it
  // (permission blocked, OS location service off, timeout, extension
  // interference…), fall back to the network-derived location of the client's
  // connection (city-level) and flag it as approximate so the audit trail says
  // exactly where the coordinates came from.
  const getBrowserPosition = () =>
    new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('Geolocation is not supported'));
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, location_source: 'browser' }),
        reject,
        { timeout: 20000, enableHighAccuracy: false, maximumAge: 600000 }
      );
    });

  const getApproxPositionFromIp = async () => {
    const res = await fetch('https://ipwho.is/?fields=success,latitude,longitude');
    const data = await res.json();
    if (!data.success || typeof data.latitude !== 'number' || typeof data.longitude !== 'number') {
      throw new Error('IP location lookup failed');
    }
    return { lat: data.latitude, lng: data.longitude, location_source: 'ip' };
  };

  const getCurrentPosition = async () => {
    try {
      return await getBrowserPosition();
    } catch (browserErr) {
      console.warn('Browser location unavailable, using approximate network location:', browserErr?.code, browserErr?.message);
      try {
        return await getApproxPositionFromIp();
      } catch (ipErr) {
        console.warn('Approximate location lookup failed:', ipErr?.message);
        throw new Error(
          'We could not determine your location. Please allow location access for this site in your browser (click the lock icon next to the address, then Site settings → Location → Allow) and try again — it is required to eSign.'
        );
      }
    }
  };

  const handleSign = async (formType) => {
    setSigningForm(formType);
    setError(null);
    let position;
    try {
      position = await getCurrentPosition();
    } catch (locErr) {
      setError(locErr.message);
      setSigningForm(null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    try {
      const res = await api.post(`/client/${clientId}/esign/${formType}/start`, {
        operation_id: operationId,
        ...position,
      });

      if (res.data.signing_url) {
        // replace, not href: Setu's page then replaces this eSign entry, so Back never returns to Setu or to this page.
        window.location.replace(res.data.signing_url);
      }
    } catch (err) {
      if (err.response?.status === 409) {
        // Generating or stuck, prompt to wait and refresh
        setError(err.response.data.message || 'Request is currently being generated. Please wait and refresh.');
      } else {
        setError(err.response?.data?.message || 'Failed to start eSign process');
      }
    } finally {
      setSigningForm(null);
    }
  };

  const handleRefreshStatus = async (formType, silent = false) => {
    try {
      const res = await api.get(`/client/${clientId}/esign/${formType}/status?operation_id=${operationId}`);
      await fetchRequirements({ silent });
      // The signed Aadhaar name did not match the name on record: the server
      // returns 200 with status 'name_mismatch' and a message. Set it after the
      // refresh, because fetchRequirements clears the error.
      if (res.data?.status === 'name_mismatch') {
        setError(res.data.message || 'The name on your Aadhaar does not match your name on record. Please contact the KYC team before signing again.');
      }
    } catch (err) {
      if (!silent) setError(err.response?.data?.message || 'Failed to check status');
    }
  };

  // Auto-detect e-Sign completion instead of relying on the client to click
  // "Refresh Status" — this is what makes Bank/Nominee/DDPI unlock
  // immediately and automatically, in the same session, the moment Personal
  // Details' e-Sign actually finishes (each check refreshes the shared
  // account via fetchRequirements() above, which clears the gate the moment
  // the server confirms sign_complete).
  useEffect(() => {
    const pendingForms = requirements.filter((r) => IN_PROGRESS.has(r.status));
    if (pendingForms.length === 0) return;
    const interval = setInterval(() => {
      pendingForms.forEach((r) => handleRefreshStatus(r.form_type, true));
    }, 5000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requirements]);

  // Once every requirement on THIS operation is signed, decide whether the
  // whole Re-KYC request is actually done. The server only ever advances the
  // operation to PENDING_VERIFICATION once there's truly nothing left to sign
  // (see esignController.finalizeSignedForm) — a standalone Bank/Nominee/DDPI
  // section reopens the operation (IN_PROGRESS) instead, so more sections
  // (e.g. Nominee right after Bank) stay reachable. So: fully done -> show the
  // success screen and hand off to the marketing site; not done yet -> just
  // return to Account Details, where the next unlocked step is now clickable.
  const operationStatus = liveOperationStatus || account?.operationStatus;
  const operationFinalized = operationStatus === 'PENDING_VERIFICATION' || operationStatus === 'COMPLETED';
  // Every form signed but the request not yet in review: keep asking the server
  // until it moves on (the requirements call finishes the request).
  useEffect(() => {
    if (!allSigned || operationFinalized) return;
    const timer = setInterval(() => fetchRequirements({ silent: true }), 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allSigned, operationFinalized]);

  useEffect(() => {
    if (!allSigned) return;
    if (!operationFinalized) {
      // Only leave once the operation has actually been reopened
      // (IN_PROGRESS). While it still says AWAITING_ESIGN the account page's
      // Document step would send the client straight back here, bouncing
      // between the two pages forever — stay put; the backend advances the
      // operation on the next status check and this effect re-runs.
      if (operationStatus === 'IN_PROGRESS') {
        // Only the Personal Details forms on this request: that was the
        // DigiLocker + e-Sign gate, so continue at Bank. Going back to the last
        // tab (Document) would auto-submit the request and lock Bank, Nominee
        // and DDPI again.
        const personalOnly = requirements.every((r) => r.form_type === 'MODIFICATION' || r.form_type === 'KRA');
        // replace, not push: keeps this eSign page out of the history, so Back doesn't return here.
        navigate(personalOnly ? '/account?step=bank' : '/account', { replace: true });
      }
      return;
    }
    setRedirectSeconds(8);
    const tick = setInterval(() => {
      setRedirectSeconds((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    const redirect = setTimeout(() => {
      window.location.href = EXTERNAL_REDIRECT_URL;
    }, 8000);
    return () => {
      clearInterval(tick);
      clearTimeout(redirect);
    };
  }, [allSigned, operationFinalized, operationStatus, navigate, requirements]);

  const handleDownload = async (formType) => {
    try {
      const res = await api.get(`/client/${clientId}/esign/${formType}/signed-pdf?operation_id=${operationId}`);
      window.open(res.data.url, '_blank');
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to get signed PDF');
    }
  };

  if (!operationId) {
    return <div className="p-8">Missing operation_id in URL</div>;
  }

  if (allSigned && operationFinalized) {
    return (
      <PageShell contentClassName="min-h-screen flex flex-col items-center justify-center p-4">
        <div className="max-w-lg w-full text-center">
          <img src={aionionLogo} alt="Aionion Capital" className="h-16 md:h-20 object-contain drop-shadow-sm mx-auto mb-6" />

          <h1
            className="text-6xl sm:text-7xl leading-tight mb-6"
            style={{ fontFamily: "'Dancing Script', cursive" }}
          >
            <span className="text-brand-blue-600">Happy </span>
            <span className="text-brand-coral-500">ReKYC..!</span>
          </h1>

          <Card className="p-8 border-white shadow-[0_8px_30px_rgb(0,0,0,0.06)] text-left space-y-4">
            <p className="font-bold text-slate-900 text-lg">Congratulations!</p>
            <p className="text-slate-600">
              Your ReKYC process has been completed successfully.
            </p>
            <p className="text-slate-600">
              Your updated details will be processed and reflected within 2 working days.
            </p>
            <p className="text-slate-600">
              You will receive a confirmation notification once your details are updated.
            </p>
            <p className="text-slate-600">Thank you for choosing us.</p>
          </Card>

          <p className="mt-6 text-sm text-slate-400">
            Redirecting you to aionioncapital.com in {redirectSeconds}s…
          </p>
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell contentClassName="min-h-screen py-8 px-4 sm:px-6 lg:px-8">
      <div className="w-full flex justify-center mb-2">
        <img src={aionionLogo} alt="Aionion Capital" className="h-16 md:h-20 object-contain drop-shadow-sm" />
      </div>

      <div className="max-w-3xl mx-auto space-y-8 mt-2">
        <div>
          <Button variant="link" onClick={() => navigate('/account', { replace: true })} className="mb-4 text-sm no-underline">
            ← Back to Account Details
          </Button>
          <h1 className="text-3xl font-bold text-slate-900 tracking-tight">eSign Documents</h1>
          <p className="mt-2 text-slate-500">Sign the generated forms for your modification request.</p>
          <div className="mt-3 h-1 w-16 rounded-full bg-gradient-to-r from-brand-blue-600 to-brand-coral-500" />
        </div>

        {error && (
          <div className="bg-red-50 text-red-700 p-4 rounded-xl flex items-center gap-3 border border-red-100">
            <AlertCircle className="w-5 h-5 flex-shrink-0" />
            <p className="text-sm font-medium">{error}</p>
          </div>
        )}

        {loading ? (
          <div className="flex justify-center p-12">
            <Loader2 className="w-8 h-8 text-brand-blue-600 animate-spin" />
          </div>
        ) : (
          <div className="space-y-4">
            {requirements.map(req => (
              <Card key={req.form_type} className="p-6">
                <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
                  <div className="flex items-center gap-4">
                    <div className={`p-3 rounded-xl flex-shrink-0 ${req.status === 'sign_complete' ? 'bg-emerald-100' : 'bg-gradient-to-br from-brand-blue-50 to-brand-coral-50'}`}>
                      <FileText className={`w-6 h-6 ${req.status === 'sign_complete' ? 'text-emerald-600' : 'text-brand-blue-600'}`} />
                    </div>
                    <div>
                      <h3 className="text-lg font-semibold text-slate-900">
                        {{
                          MODIFICATION: 'Re-KYC Modification Form',
                          KRA: 'KRA KYC Form',
                          BANK: 'Bank Details Form',
                          NOMINEE: 'Nominee Details Form',
                          DDPI: 'DDPI Form',
                        }[req.form_type] || req.form_type}
                      </h3>
                      <div className="flex items-center gap-2 mt-1 text-sm text-slate-500">
                        <span>Status:</span>
                        <span className={`font-medium ${
                          req.status === 'sign_complete' ? 'text-emerald-600' :
                          IN_PROGRESS.has(req.status) ? 'text-amber-600' :
                          req.status === 'failed' || req.status === 'name_mismatch' ? 'text-red-600' : 'text-slate-600'
                        }`}>
                          {req.status === 'sign_complete' ? 'Signed' :
                           IN_PROGRESS.has(req.status) ? 'Awaiting Signature / Processing' :
                           req.status === 'name_mismatch' ? 'Name mismatch: contact KYC team' :
                           req.status === 'failed' ? 'Failed' : 'Not Started'}
                        </span>
                      </div>
                    </div>
                  </div>

                  {req.status === 'sign_complete' ? (
                    <Button variant="subtle" size="md" className="flex-1 sm:flex-none" onClick={() => handleDownload(req.form_type)}>
                      <Download className="w-4 h-4" /> Download
                    </Button>
                  ) : IN_PROGRESS.has(req.status) ? (
                    <div className="flex items-center gap-3 w-full sm:w-auto">
                      {req.signing_url && (
                        <Button as="a" href={req.signing_url} onClick={(e) => { e.preventDefault(); window.location.replace(req.signing_url); }} variant="primary" size="md" className="flex-1 sm:flex-none">
                          Continue Signing <ArrowRight className="w-4 h-4" />
                        </Button>
                      )}
                      <Button variant="secondary" size="md" className="flex-1 sm:flex-none" onClick={() => handleRefreshStatus(req.form_type)}>
                        <RefreshCw className="w-4 h-4" /> Refresh Status
                      </Button>
                    </div>
                  ) : null}
                </div>

                {req.status !== 'sign_complete' && !IN_PROGRESS.has(req.status) && (
                  <div className="mt-5 pt-5 border-t border-slate-100">
                    {previewUrls[req.form_type] ? (
                      <iframe
                        title={`${req.form_type} preview`}
                        src={previewUrls[req.form_type]}
                        className="w-full h-[500px] rounded-lg border border-slate-200"
                      />
                    ) : previewErrors[req.form_type] ? (
                      <div className="flex items-center justify-center min-h-40 p-4 text-red-600 text-sm gap-2 text-center">
                        <AlertCircle className="w-4 h-4 flex-shrink-0" /> {previewErrors[req.form_type]}
                      </div>
                    ) : (
                      <div className="flex items-center justify-center h-40 text-slate-400 text-sm gap-2">
                        <Loader2 className="w-4 h-4 animate-spin" /> Loading preview…
                      </div>
                    )}
                    <div className="flex justify-end mt-4">
                      <Button
                        variant="primary"
                        size="md"
                        onClick={() => handleSign(req.form_type)}
                        disabled={signingForm === req.form_type}
                      >
                        {signingForm === req.form_type ? (
                          <><Loader2 className="w-4 h-4 animate-spin" /> Generating...</>
                        ) : (
                          <>{req.status === 'name_mismatch' ? 'Sign again' : 'Proceed to eSign'} <ArrowRight className="w-4 h-4" /></>
                        )}
                      </Button>
                    </div>
                  </div>
                )}
              </Card>
            ))}
          </div>
        )}
      </div>
    </PageShell>
  );
}
