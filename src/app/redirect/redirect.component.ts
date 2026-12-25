import { Component, OnInit, inject, PLATFORM_ID } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { isPlatformBrowser } from '@angular/common';
import { UrlShortenerService } from '../services/url-shortener.service';
import { ApiErrorResponse } from '../models/api.models';
import { MESSAGES } from '../i18n';

@Component({
  selector: 'app-redirect',
  standalone: true,
  template: `
    <div class="min-h-screen flex items-center justify-center bg-gray-50">
      <div class="text-center">
        <div class="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto mb-4"></div>
        <p class="text-gray-600">{{ redirectingMessage }}</p>
      </div>
    </div>
  `,
})
export class RedirectComponent implements OnInit {
  protected readonly redirectingMessage = MESSAGES.redirect.redirecting;
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly urlShortenerService = inject(UrlShortenerService);
  private readonly platformId = inject(PLATFORM_ID);

  ngOnInit(): void {
    // Only perform client-side fallback redirects in the browser; server/edge handles HTTP 302
    if (!isPlatformBrowser(this.platformId)) {
      return;
    }

    const shortCode = this.route.snapshot.paramMap.get('shortCode');

    if (!shortCode) {
      this.router.navigate(['/']);
      return;
    }

    // API expects just the short code, not the full URL
    this.urlShortenerService
      .getLongUrl({ shortUrl: shortCode })
      .subscribe({
        next: (response) => {
          if (this.isSafeHttpUrl(response.longUrl)) {
            window.location.replace(response.longUrl);
          } else {
            this.router.navigate(['/']);
          }
        },
        error: (error: ApiErrorResponse) => {
          if (error?.error === 'URL_EXPIRED' || error?.status === 410) {
            this.router.navigate(['/'], { queryParams: { expired: '1' } });
          } else {
            this.router.navigate(['/']);
          }
        },
      });
  }

  private isSafeHttpUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }
}

