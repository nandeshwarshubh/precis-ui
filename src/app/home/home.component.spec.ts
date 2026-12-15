import { TestBed } from '@angular/core/testing';
import { throwError } from 'rxjs';
import { HomeComponent } from './home.component';
import { UrlShortenerService } from '../services/url-shortener.service';
import { ApiErrorResponse } from '../models/api.models';

describe('HomeComponent alias conflict suggestions', () => {
  const shortenUrlMock = vi.fn();

  beforeEach(async () => {
    shortenUrlMock.mockReset();

    await TestBed.configureTestingModule({
      imports: [HomeComponent],
      providers: [
        {
          provide: UrlShortenerService,
          useValue: {
            shortenUrl: shortenUrlMock,
          },
        },
      ],
    }).compileComponents();
  });

  it('renders backend-verified suggestions on 409 conflict and applies clicked suggestion', () => {
    const conflictError: ApiErrorResponse = {
      error: 'ALIAS_ALREADY_EXISTS',
      message: "Short URL 'existing' is already in use. Please choose a different alias.",
      status: 409,
      timestamp: '2026-12-15T00:00:00Z',
      suggestions: ['exist-26', 'exist-v2', 'too-long-invalid', 'api', 'existi-2'],
    };
    shortenUrlMock.mockReturnValue(throwError(() => conflictError));

    const fixture = TestBed.createComponent(HomeComponent);
    const component = fixture.componentInstance as unknown as {
      longUrl: { set: (v: string) => void };
      alias: { set: (v: string) => void; (): string };
      uiState: () => string;
      onSubmit: () => void;
    };

    component.longUrl.set('https://example.com');
    component.alias.set('existing');
    component.onSubmit();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const pills = Array.from(el.querySelectorAll('button[type="button"]'))
      .map((btn) => btn.querySelector('span')?.textContent?.trim())
      .filter((text): text is string => Boolean(text));

    expect(component.uiState()).toBe('conflict');
    expect(pills).toEqual(['exist-26', 'exist-v2', 'existi-2']);

    const firstSuggestionBtn = el.querySelector('button[type="button"]') as HTMLButtonElement;
    firstSuggestionBtn.click();
    fixture.detectChanges();

    expect(component.alias()).toBe('exist-26');
    expect(component.uiState()).toBe('landing');
  });

  it('hides the suggestions row when 409 response has no suggestions', () => {
    const conflictError: ApiErrorResponse = {
      error: 'ALIAS_ALREADY_EXISTS',
      message: "Short URL 'existing' is already in use.",
      status: 409,
      timestamp: '2026-12-15T00:00:00Z',
    };
    shortenUrlMock.mockReturnValue(throwError(() => conflictError));

    const fixture = TestBed.createComponent(HomeComponent);
    const component = fixture.componentInstance as unknown as {
      longUrl: { set: (v: string) => void };
      alias: { set: (v: string) => void };
      onSubmit: () => void;
    };

    component.longUrl.set('https://example.com');
    component.alias.set('existing');
    component.onSubmit();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).not.toContain('Try one of these:');
    expect(el.querySelectorAll('button[type="button"]').length).toBe(0);
  });

  it('resets both longUrl and custom alias when clearing from error state', () => {
    const validationError: ApiErrorResponse = {
      error: 'VALIDATION_ERROR',
      message: 'Invalid URL format.',
      status: 400,
      timestamp: '2026-12-15T00:00:00Z',
    };
    shortenUrlMock.mockReturnValue(throwError(() => validationError));

    const fixture = TestBed.createComponent(HomeComponent);
    const component = fixture.componentInstance as unknown as {
      longUrl: { set: (v: string) => void; (): string };
      alias: { set: (v: string) => void; (): string };
      uiState: () => string;
      onSubmit: () => void;
    };

    component.longUrl.set('not-a-url');
    component.alias.set('myalias');
    component.onSubmit();
    fixture.detectChanges();

    expect(component.uiState()).toBe('error');

    const el = fixture.nativeElement as HTMLElement;
    const clearBtn = Array.from(el.querySelectorAll('button[type="button"]')).find(
      (btn) => btn.textContent?.trim() === 'close',
    ) as HTMLButtonElement;
    expect(clearBtn).toBeTruthy();

    clearBtn.click();
    fixture.detectChanges();

    expect(component.longUrl()).toBe('');
    expect(component.alias()).toBe('');
    expect(component.uiState()).toBe('landing');
  });

  it('prevents submitting an empty or whitespace-only URL and shows required validation error', () => {
    const fixture = TestBed.createComponent(HomeComponent);
    const component = fixture.componentInstance as unknown as {
      longUrl: { set: (v: string) => void };
      canSubmit: () => boolean;
      onSubmit: () => void;
    };

    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const submitBtn = el.querySelector('button[type="submit"]') as HTMLButtonElement;

    expect(component.canSubmit()).toBe(false);
    expect(submitBtn.disabled).toBe(true);
    expect(el.querySelector('#long-url-error')).toBeNull();

    // Whitespace-only URL stays disabled and blocks submit
    component.longUrl.set('   ');
    fixture.detectChanges();
    expect(component.canSubmit()).toBe(false);
    expect(submitBtn.disabled).toBe(true);

    component.onSubmit();
    fixture.detectChanges();
    expect(shortenUrlMock).not.toHaveBeenCalled();
    expect(el.querySelector('#long-url-error')?.textContent).toContain('URL is required');

    // Entering a non-empty URL clears the error and enables submit
    component.longUrl.set('https://example.com');
    fixture.detectChanges();
    expect(component.canSubmit()).toBe(true);
    expect(submitBtn.disabled).toBe(false);
    expect(el.querySelector('#long-url-error')).toBeNull();
  });
});
