import React, { useState } from 'react';
import { useNavigate, useLocation, useSearchParams } from 'react-router-dom';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { ImageWithFallback } from './figma/ImageWithFallback';
import { DemoVideo } from './DemoVideo';
import { useAuth } from '../contexts/AuthContext';
import { ExternalLink, Eye, EyeOff } from 'lucide-react';
import logoImage from '../assets/courttime-logo.png';

const socialLinks = [
  { label: 'YouTube', href: 'https://www.youtube.com/@CourtTimeApp' },
  { label: 'Facebook', href: 'https://www.facebook.com/profile.php?id=61592403848126' },
  { label: 'Instagram', href: 'https://www.instagram.com/courttimetennisapp/' },
];

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const setupToken = searchParams.get('setupToken') || undefined;
  const registerPath = setupToken
    ? `/register?setupToken=${encodeURIComponent(setupToken)}`
    : '/register';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const { login } = useAuth();

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);

    try {
      const success = await login(email, password, setupToken);
      if (success) {
        // Keep the query string too: email deep links carry ?facilityId= to open the right club.
        const fromLoc = (location.state as any)?.from;
        const from = fromLoc?.pathname
          ? `${fromLoc.pathname}${fromLoc.search || ''}${fromLoc.hash || ''}`
          : '/calendar';
        navigate(from, { replace: true });
      }
    } catch (error) {
      console.error('Login error:', error);
    } finally {
      setIsLoading(false);
    }
  };


  return (
    <div className="min-h-screen flex">
      {/* Left side - Hero section */}
      <div className="hidden lg:flex lg:w-1/2 relative">
        <ImageWithFallback
          src="https://images.unsplash.com/photo-1622668460389-f92e9ed21616?crop=entropy&cs=tinysrgb&fit=max&fm=jpg&ixlib=rb-4.1.0&q=80&w=1080"
          alt="Tennis court"
          className="absolute inset-0 w-full h-full object-cover"
        />
        <div className="absolute inset-0 bg-black/40" />
        <div className="absolute inset-0 z-10 flex flex-col justify-center items-center px-12 text-white text-center">
          <h1 className="text-4xl font-bold mb-4">CourtTime</h1>
          <p className="text-xl mb-6 leading-relaxed max-w-lg">
            Book your favorite courts with ease. From tennis to pickleball,
            find and reserve the perfect space for your game.
          </p>
          <div className="mb-6 w-full max-w-md">
            <DemoVideo />
          </div>
          <div className="flex flex-col items-center space-y-2 text-center">
            <div className="flex items-center justify-center gap-3">
              <div className="w-2 h-2 bg-green-400 rounded-full" />
              <span>Instant booking confirmation</span>
            </div>
            <div className="flex items-center justify-center gap-3">
              <div className="w-2 h-2 bg-green-400 rounded-full" />
              <span>Real-time availability</span>
            </div>
            <div className="flex items-center justify-center gap-3">
              <div className="w-2 h-2 bg-green-400 rounded-full" />
              <span>Easy cancellation & rescheduling</span>
            </div>
          </div>
          <button
            onClick={() => navigate('/about')}
            className="mt-6 inline-flex items-center gap-2 rounded-lg border-2 border-white px-6 py-3 text-white font-medium transition-colors duration-200 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 focus-visible:ring-offset-2 focus-visible:ring-offset-transparent"
          >
            Learn More
            <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M10.293 3.293a1 1 0 011.414 0l6 6a1 1 0 010 1.414l-6 6a1 1 0 01-1.414-1.414L14.586 11H3a1 1 0 110-2h11.586l-4.293-4.293a1 1 0 010-1.414z" clipRule="evenodd" />
            </svg>
          </button>
        </div>
      </div>

      {/* Right side - Login form */}
      <div className="w-full lg:w-1/2 flex items-center justify-center p-8">
        <div className="w-full max-w-md">
          <div className="text-center mb-8 lg:hidden">
            <img src={logoImage} alt="CourtTime" className="h-32 w-auto mx-auto mb-2 object-contain" />
            <p className="text-muted-foreground">Book courts with ease</p>
            <button
              type="button"
              onClick={() => navigate('/about')}
              className="mt-4 inline-flex items-center gap-2 rounded-lg border border-border bg-background px-4 py-2 text-sm font-medium transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              Learn More About CourtTime
              <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
                <path fillRule="evenodd" d="M10.293 3.293a1 1 0 011.414 0l6 6a1 1 0 010 1.414l-6 6a1 1 0 01-1.414-1.414L14.586 11H3a1 1 0 110-2h11.586l-4.293-4.293a1 1 0 010-1.414z" clipRule="evenodd" />
              </svg>
            </button>
          </div>

          {/* Logo above login card for desktop */}
          <div className="hidden lg:block text-center mb-8">
            <img src={logoImage} alt="CourtTime" className="h-16 w-auto mx-auto" />
          </div>

          <Card>
            <CardHeader className="text-center">
              <CardTitle>{setupToken ? 'Log in to Join Facility' : 'Welcome to CourtTime'}</CardTitle>
              <CardDescription>
                {setupToken
                  ? 'Use your existing CourtTime account to add this facility.'
                  : 'Sign in to manage facilities and book courts'}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleLogin} className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="email">Email</Label>
                  <Input
                    id="email"
                    type="email"
                    placeholder="Enter your email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="password">Password</Label>
                    <button
                      type="button"
                      onClick={() => navigate('/forgot-password')}
                      className="text-sm text-primary transition-colors hover:text-primary/80 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:rounded-sm"
                    >
                      Forgot password?
                    </button>
                  </div>
                  <div className="relative">
                    <Input
                      id="password"
                      type={showPassword ? 'text' : 'password'}
                      placeholder="Enter your password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="pr-10"
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-3 top-0 flex h-9 items-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:rounded-sm"
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                <Button
                  type="submit"
                  className="w-full"
                  disabled={isLoading}
                >
                  {isLoading ? 'Signing In...' : 'Sign In'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full lg:hidden"
                  onClick={() => navigate('/about')}
                >
                  Learn More About CourtTime
                </Button>
              </form>

              {/* Registration Options */}
              <div className="mt-6 space-y-3">
                <div className="relative">
                  <div className="absolute inset-0 flex items-center">
                    <div className="w-full border-t border-border" />
                  </div>
                  <div className="relative flex justify-center text-sm">
                    <span className="bg-card px-2 text-muted-foreground">New to CourtTime?</span>
                  </div>
                </div>

                <div className="space-y-2">
                  <Button
                    variant="outline"
                    className="w-full"
                    onClick={() => navigate(registerPath)}
                  >
                    Create Player Account
                  </Button>
                  <Button
                    variant="outline"
                    className="w-full"
                    onClick={() => navigate('/register/facility')}
                  >
                    Register a Facility
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>

          <nav className="mt-6 text-center" aria-label="CourtTime social media">
            <p className="mb-2 text-sm text-muted-foreground">Follow CourtTime</p>
            <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
              {socialLinks.map((socialLink) => (
                <a
                  key={socialLink.label}
                  href={socialLink.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-sm font-medium text-primary transition-colors hover:text-primary/80 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:rounded-sm"
                  aria-label={`Follow CourtTime on ${socialLink.label} (opens in a new tab)`}
                >
                  {socialLink.label}
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              ))}
            </div>
          </nav>
        </div>
      </div>
    </div>
  );
}
