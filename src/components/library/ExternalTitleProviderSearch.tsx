import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  LuCircleAlert,
  LuCircleCheck,
  LuFilm,
  LuLoaderCircle,
  LuPlay,
  LuSearch,
} from "react-icons/lu";
import type {
  ExternalItemAttachment,
  ExternalListRouteContext,
} from "../../lib/library/externalListTypes";
import {
  testProviderPost,
  titleSuggestions,
} from "../../lib/library/externalTitleHelpers";
import type { Post } from "../../lib/providers/types";
import { providerManager } from "../../lib/services/ProviderManager";
import type { ProviderExtension } from "../../lib/storage/extensionStorage";
import { FocusableButton } from "../layout/FocusableButton";
import { FocusableInput } from "../layout/FocusableInput";

interface ExternalTitleProviderSearchProps {
  item: ExternalListRouteContext;
  provider: ProviderExtension;
  onSelectPost: (attachment: Omit<ExternalItemAttachment, "attachedAt">) => void;
}

type TestState = { status: "testing" | "ok" | "fail"; message: string };

export const ExternalTitleProviderSearch: React.FC<ExternalTitleProviderSearchProps> = ({
  item,
  provider,
  onSelectPost,
}) => {
  const [searchQuery, setSearchQuery] = useState(item.title);
  const [submittedQuery, setSubmittedQuery] = useState(item.title);
  const [results, setResults] = useState<Post[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const abortRef = useRef<AbortController | null>(null);
  const testAbortsRef = useRef<AbortController[]>([]);

  const suggestions = useMemo(
    () => titleSuggestions(item.title, item.altTitle),
    [item.title, item.altTitle],
  );

  const abortTests = () => {
    for (const controller of testAbortsRef.current) {
      controller.abort();
    }
    testAbortsRef.current = [];
  };

  useEffect(() => {
    abortTests();
    setTests({});
  }, [provider.value, submittedQuery]);

  useEffect(() => () => abortTests(), []);

  useEffect(() => {
    setSearchQuery(item.title);
    setSubmittedQuery(item.title);
    setResults([]);
    setSearchError("");
  }, [item.key, item.title, provider.value]);

  useEffect(() => {
    const clean = submittedQuery.trim();
    if (!clean) {
      setResults([]);
      setSearching(false);
      setSearchError("");
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setSearching(true);
    setSearchError("");

    providerManager
      .getSearchPosts({
        searchQuery: clean,
        page: 1,
        providerValue: provider.value,
        signal: controller.signal,
      })
      .then((posts) => {
        if (!controller.signal.aborted) {
          setResults(Array.isArray(posts) ? posts : []);
        }
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setResults([]);
        setSearchError(
          reason instanceof Error ? reason.message : "Failed to search provider.",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setSearching(false);
        }
      });

    return () => {
      controller.abort();
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    };
  }, [provider.value, submittedQuery, searchAttempt]);

  const submitSearch = () => {
    const next = searchQuery.trim();
    if (!next) return;
    if (next === submittedQuery) setSearchAttempt((value) => value + 1);
    else setSubmittedQuery(next);
  };

  const runTest = (link: string) => {
    const controller = new AbortController();
    testAbortsRef.current.push(controller);
    setTests((prev) => ({ ...prev, [link]: { status: "testing", message: "Testing…" } }));
    testProviderPost(provider.value, link, controller.signal)
      .then((message) => ({ status: "ok" as const, message }))
      .catch((reason) => ({
        status: "fail" as const,
        message: reason instanceof Error ? reason.message : "Test failed",
      }))
      .then((result) => {
        if (!controller.signal.aborted) {
          setTests((prev) => ({ ...prev, [link]: result }));
        }
      });
  };

  return (
    <>
      <form
        className="external-search-bar"
        onSubmit={(event) => {
          event.preventDefault();
          submitSearch();
        }}
      >
        <FocusableInput
          wrapperClassName="extension-dialog-input"
          startIcon={<LuSearch size={17} />}
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder="Search title…"
          aria-label="Search provider"
          autoFocus
        />
        <FocusableButton type="submit" className="dialog-primary-button">
          Search
        </FocusableButton>
      </form>

      {suggestions.length > 0 && (
        <div className="external-suggestion-row">
          {suggestions.map((suggestion) => (
            <FocusableButton
              key={suggestion}
              className="external-suggestion-chip"
              onClick={() => {
                setSearchQuery(suggestion);
                setSubmittedQuery(suggestion);
              }}
            >
              Try: {suggestion}
            </FocusableButton>
          ))}
        </div>
      )}

      <div className="external-dialog-scroll">
        {searching ? (
          <p className="local-content-status" role="status">
            <LuLoaderCircle className="spin" size={18} /> Searching {provider.display_name}…
          </p>
        ) : searchError ? (
          <div className="external-empty-box">
            <p className="external-field-error" role="alert">
              {searchError}
            </p>
            <FocusableButton
              className="dialog-text-button"
              onClick={() => setSearchAttempt((value) => value + 1)}
            >
              Retry
            </FocusableButton>
          </div>
        ) : results.length === 0 ? (
          <div className="external-empty-box">
            No matches found on {provider.display_name}. Try editing the search title.
          </div>
        ) : (
          results.map((post, index) => {
            const test = tests[post.link];
            return (
              <div key={`${post.link}:${index}`} className="external-search-result">
                <FocusableButton
                  className="external-result-select"
                  onClick={() =>
                    onSelectPost({
                      provider: provider.value,
                      link: post.link,
                      title: post.title,
                      poster: post.image || item.poster,
                    })
                  }
                >
                  <span className="external-result-poster">
                    {post.image ? <img src={post.image} alt="" /> : <LuFilm size={18} />}
                  </span>
                  <span className="external-result-copy">
                    <strong>{post.title}</strong>
                    {post.tag && <small>{post.tag}</small>}
                    {test && (
                      <small
                        className={
                          test.status === "ok"
                            ? "external-test-ok"
                            : test.status === "fail"
                              ? "external-test-fail"
                              : undefined
                        }
                      >
                        {test.message}
                      </small>
                    )}
                  </span>
                </FocusableButton>
                <FocusableButton
                  className="external-test-button"
                  disabled={test?.status === "testing"}
                  aria-label={`Test ${post.title}`}
                  onClick={() => runTest(post.link)}
                >
                  {test?.status === "testing" ? (
                    <LuLoaderCircle className="spin" size={18} />
                  ) : test?.status === "ok" ? (
                    <LuCircleCheck size={18} className="external-test-ok" />
                  ) : test?.status === "fail" ? (
                    <LuCircleAlert size={18} className="external-test-fail" />
                  ) : (
                    <LuPlay size={18} />
                  )}
                  <span>Test</span>
                </FocusableButton>
              </div>
            );
          })
        )}
      </div>
    </>
  );
};
