import React from "react";
import { AlertCircle } from "lucide-react";

// Gentle inline summary shown above the submit buttons when a listing is
// incomplete. Lists the missing requirements instead of blocking with alerts.
export default function ListingValidationSummary({ title, messages }) {
  if (!messages || messages.length === 0) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3"
    >
      <div className="flex items-start gap-2">
        <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
        <div>
          <p className="text-sm font-semibold text-amber-900">{title}</p>
          <ul className="mt-1 list-disc list-inside space-y-0.5 text-sm text-amber-800">
            {messages.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}