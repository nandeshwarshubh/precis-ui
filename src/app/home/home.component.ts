import { Component, signal, computed, inject, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { UrlShortenerService } from '../services/url-shortener.service';
import { UiState, ApiErrorResponse, ExpiryPreset, UrlUtils } from '../models/api.models';
import { environment } from '../../environments/environment';
import { MESSAGES } from '../i18n';

const VALID_ALIAS_REGEX = /^[a-zA-Z0-9_-]{3,8}$/;
const RESERVED_ALIASES = new Set(['api']);
const MIN_EXPIRY_MS = 60 * 1000;
const MAX_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;
const PRESET_DURATIONS_MS: Record<Exclude<ExpiryPreset, 'never' | 'custom'>, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

@Component({
  selector: 'app-home',
  imports: [FormsModule],
  templateUrl: './home.component.html',
  styleUrl: './home.component.css',
})
export class HomeComponent {
  private readonly urlShortenerService = inject(UrlShortenerService);
  private readonly platformId = inject(PLATFORM_ID);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly router = inject(Router, { optional: true });

  // Writable signals for form fields - works with ngModel in SSR
  protected longUrl = signal('');
  protected alias = signal('');
  protected expiryPreset = signal<ExpiryPreset>('never');
  protected customExpiresAt = signal('');
  protected readonly shortUrl = signal('');
  protected readonly shortUrlExpiresAt = signal<string | null>(null);
  protected readonly errorMessage = signal('');
  protected readonly conflictSuggestions = signal<string[]>([]);
  protected readonly uiState = signal<UiState>('landing');
  protected readonly isSubmitting = signal(false);
  protected readonly urlTouched = signal(false);
  protected readonly expiryTouched = signal(false);
  protected readonly showExpiredNotice = signal(false);

  // Expose messages to template
  protected readonly messages = MESSAGES;

  constructor() {
    this.route?.queryParamMap.subscribe((params) => {
      if (params.get('expired') === '1') {
        this.showExpiredNotice.set(true);
      }
    });
  }

  // Computed property for UI base URL display (without protocol)
  protected readonly uiBaseUrlDisplay = computed(() => {
    const url = environment.uiBaseUrl;
    return url.replace(/^https?:\/\//, '');
  });

  protected readonly isUrlEmpty = computed(() => {
    return this.longUrl().trim().length === 0;
  });

  protected readonly showUrlRequiredError = computed(() => {
    return this.urlTouched() && this.isUrlEmpty();
  });

  protected readonly customExpiryError = computed(() => {
    if (this.expiryPreset() !== 'custom') {
      return '';
    }
    const raw = this.customExpiresAt().trim();
    if (!raw) {
      return this.expiryTouched() ? this.messages.validation.expiryRequired : '';
    }
    const ms = Date.parse(raw);
    if (Number.isNaN(ms) || ms < Date.now() + MIN_EXPIRY_MS) {
      return this.messages.validation.expiryTooSoon;
    }
    if (ms > Date.now() + MAX_EXPIRY_MS) {
      return this.messages.validation.expiryTooFar;
    }
    return '';
  });

  protected readonly isCustomExpiryInvalid = computed(() => {
    if (this.expiryPreset() !== 'custom') {
      return false;
    }
    const raw = this.customExpiresAt().trim();
    if (!raw) {
      return true;
    }
    return this.customExpiryError().length > 0;
  });

  protected readonly formattedExpiresAt = computed(() => {
    const raw = this.shortUrlExpiresAt();
    if (!raw) {
      return '';
    }
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  });

  protected readonly canSubmit = computed(() => {
    return !this.isSubmitting() && !this.isUrlEmpty() && !this.isCustomExpiryInvalid();
  });

  protected onExpiryPresetChange(preset: ExpiryPreset): void {
    this.expiryPreset.set(preset);
    this.expiryTouched.set(false);
    if (preset !== 'custom') {
      this.customExpiresAt.set('');
    }
  }

  protected onDismissExpiredNotice(): void {
    this.showExpiredNotice.set(false);
    this.router?.navigate([], {
      queryParams: { expired: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  onSubmit(): void {
    if (this.isUrlEmpty()) {
      this.urlTouched.set(true);
      return;
    }

    if (this.isCustomExpiryInvalid()) {
      this.expiryTouched.set(true);
      return;
    }

    if (!this.canSubmit()) {
      return;
    }

    this.isSubmitting.set(true);
    this.errorMessage.set('');
    this.conflictSuggestions.set([]);
    this.showExpiredNotice.set(false);

    const trimmedAlias = this.alias().trim();
    const expiresAt = this.resolveExpiresAtIso();
    const request = {
      longUrl: this.longUrl().trim(),
      ...(trimmedAlias && { customAlias: trimmedAlias }),
      ...(expiresAt && { expiresAt }),
    };

    this.urlShortenerService.shortenUrl(request).subscribe({
      next: (response) => {
        // Extract short code from API response and construct UI-based URL
        const shortCode = UrlUtils.extractShortCode(response.shortUrl);
        const uiShortUrl = `${environment.uiBaseUrl}/${shortCode}`;
        this.shortUrl.set(uiShortUrl);
        this.shortUrlExpiresAt.set(response.expiresAt ?? null);
        this.uiState.set('success');
        this.isSubmitting.set(false);
      },
      error: (error: ApiErrorResponse) => {
        switch (error.error) {
          case 'ALIAS_ALREADY_EXISTS':
            this.handleAliasConflict(error);
            break;
          case 'VALIDATION_ERROR':
            this.handleValidationError(error);
            break;
          case 'NOT_FOUND':
          case 'INTERNAL_SERVER_ERROR':
          default:
            this.handleGenericError(error);
            break;
        }
        this.isSubmitting.set(false);
      },
    });
  }

  private resolveExpiresAtIso(): string | undefined {
    const preset = this.expiryPreset();
    if (preset === 'never') {
      return undefined;
    }
    if (preset === 'custom') {
      const parsed = new Date(this.customExpiresAt().trim());
      return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
    }
    return new Date(Date.now() + PRESET_DURATIONS_MS[preset]).toISOString();
  }

  private handleAliasConflict(error: ApiErrorResponse): void {
    this.uiState.set('conflict');
    const suggestions = (error.suggestions ?? []).filter(
      (suggestion) =>
        typeof suggestion === 'string' &&
        VALID_ALIAS_REGEX.test(suggestion) &&
        !RESERVED_ALIASES.has(suggestion.toLowerCase()),
    );
    this.conflictSuggestions.set(suggestions);
    this.errorMessage.set(error.message);
  }

  private handleValidationError(error: ApiErrorResponse): void {
    this.uiState.set('error');
    this.errorMessage.set(error.message);
  }

  private handleGenericError(error: ApiErrorResponse): void {
    this.uiState.set('error');
    this.errorMessage.set(error.message);
  }

  protected onSuggestionClick(suggestion: string): void {
    this.alias.set(suggestion);
    this.uiState.set('landing');
    this.errorMessage.set('');
    this.conflictSuggestions.set([]);
  }

  protected onShortenAnother(): void {
    this.resetForm();
  }

  protected async onCopyLink(): Promise<void> {
    if (!isPlatformBrowser(this.platformId)) {
      return;
    }

    try {
      await navigator.clipboard.writeText(this.shortUrl());
    } catch (err) {
      // Silently fail on copy error
    }
  }

  protected onClearInput(): void {
    this.longUrl.set('');
    this.alias.set('');
    this.expiryPreset.set('never');
    this.customExpiresAt.set('');
    this.expiryTouched.set(false);
    this.shortUrlExpiresAt.set(null);
    this.resetToLanding();
  }

  private resetForm(): void {
    this.longUrl.set('');
    this.alias.set('');
    this.expiryPreset.set('never');
    this.customExpiresAt.set('');
    this.shortUrl.set('');
    this.shortUrlExpiresAt.set(null);
    this.errorMessage.set('');
    this.conflictSuggestions.set([]);
    this.urlTouched.set(false);
    this.expiryTouched.set(false);
    this.uiState.set('landing');
    this.isSubmitting.set(false);
  }

  private resetToLanding(): void {
    this.errorMessage.set('');
    this.conflictSuggestions.set([]);
    this.urlTouched.set(false);
    this.expiryTouched.set(false);
    this.uiState.set('landing');
  }
}

